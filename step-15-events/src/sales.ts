// The sales tools' SQL. Every query here is fixed: written and reviewed by us, with
// values passed as parameters ($1, $2...). The model only ever picks a NAME from a
// list; it never writes SQL, so it can't read another company's rows or run
// something expensive.
//
// $1 is always the signed-in user's company (org_id from the verified token), and
// every table is filtered or joined on it.
import type { Client } from "pg";

// ---------------------------------------------------------------- describe_schema

export const SALES_TABLES = ["customers", "categories", "products", "orders", "order_items"] as const;

// One line per table, for the model: what a row is.
const TABLE_PURPOSE: Record<(typeof SALES_TABLES)[number], string> = {
	customers: "One row per customer (shop) the company sells to, with the city stored once.",
	categories: "One row per product category, one spelling each.",
	products: "One row per product, its category and today's catalog price (list_price).",
	orders: "One row per order: its number, date and customer, and the user who recorded it (created_by, empty for orders from the old spreadsheet).",
	order_items:
		"One row per product in an order: quantity and unit_price, the price on the day of the sale (a copy kept on purpose, so old orders never change).",
};

export interface TableDescription {
	name: string;
	purpose: string;
	rows_in_your_company: number;
	columns: { name: string; type: string; nullable: boolean }[];
	keys_and_rules: string[];
}

export async function describeSchema(db: Client, orgId: string): Promise<TableDescription[]> {
	const columns = await db.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(
		`SELECT table_name, column_name, data_type, is_nullable
		 FROM information_schema.columns
		 WHERE table_schema = 'public' AND table_name = ANY($1)
		 ORDER BY table_name, ordinal_position`,
		[SALES_TABLES],
	);
	// Primary keys, foreign keys, UNIQUE and CHECK rules, as Postgres writes them.
	const rules = await db.query<{ table_name: string; rule: string }>(
		`SELECT c.conrelid::regclass::text AS table_name, pg_get_constraintdef(c.oid) AS rule
		 FROM pg_constraint c
		 WHERE c.conrelid = ANY($1::regclass[]) AND c.contype IN ('p', 'f', 'u', 'c')
		 ORDER BY c.contype DESC, c.conname`,
		[SALES_TABLES.map((name) => `public.${name}`)],
	);
	const counts = await db.query<{ table_name: string; n: number }>(
		`SELECT 'customers' AS table_name, count(*)::int AS n FROM customers WHERE org_id = $1
		 UNION ALL SELECT 'categories', count(*)::int FROM categories WHERE org_id = $1
		 UNION ALL SELECT 'products', count(*)::int FROM products WHERE org_id = $1
		 UNION ALL SELECT 'orders', count(*)::int FROM orders WHERE org_id = $1
		 UNION ALL SELECT 'order_items', count(*)::int FROM order_items WHERE org_id = $1`,
		[orgId],
	);
	return SALES_TABLES.map((name) => ({
		name,
		purpose: TABLE_PURPOSE[name],
		rows_in_your_company: counts.rows.find((row) => row.table_name === name)?.n ?? 0,
		columns: columns.rows
			.filter((row) => row.table_name === name)
			.map((row) => ({ name: row.column_name, type: row.data_type, nullable: row.is_nullable === "YES" })),
		keys_and_rules: rules.rows.filter((row) => row.table_name === name).map((row) => row.rule),
	}));
}

// ------------------------------------------------------- answer_business_question

export const BUSINESS_QUESTIONS = [
	"monthly_revenue",
	"top_products",
	"top_customers",
	"revenue_by_category",
	"revenue_by_city",
	"average_order_value",
	"repeat_customers",
	"products_never_sold",
	"slow_movers",
	"price_changes",
] as const;
export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

// For the tool's description: what each name answers.
export const QUESTION_MEANINGS: Record<BusinessQuestion, string> = {
	monthly_revenue: "revenue and number of orders in each month",
	top_products: "best-selling products by revenue, with units sold",
	top_customers: "customers who bought the most, by revenue",
	revenue_by_category: "revenue per product category",
	revenue_by_city: "revenue per customer city",
	average_order_value: "number of orders, total revenue and average order value",
	repeat_customers: "customers with more than one order, and how many orders each",
	products_never_sold: "products in the catalog with no sales (ignores the year)",
	slow_movers: "products that sold, but the fewest units",
	price_changes: "products sold at more than one price, with the lowest and highest sale price",
};

// Revenue is always quantity x the price ON THE ORDER LINE, never today's list price.
export const LINE_REVENUE = "i.quantity * i.unit_price";
// $2 is the year, or null for all years.
const IN_YEAR = "($2::int IS NULL OR extract(year FROM o.order_date) = $2)";

// $3 is the row limit, where a question has one.
const QUESTION_SQL: Record<BusinessQuestion, string> = {
	monthly_revenue: `
		SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
		       count(DISTINCT o.order_id)::int AS orders,
		       sum(${LINE_REVENUE})::float8 AS revenue
		FROM orders o JOIN order_items i USING (org_id, order_id)
		WHERE o.org_id = $1 AND ${IN_YEAR}
		GROUP BY 1 ORDER BY 1`,
	top_products: `
		SELECT p.name AS product, c.name AS category,
		       sum(i.quantity)::int AS units, sum(${LINE_REVENUE})::float8 AS revenue
		FROM order_items i
		JOIN orders o USING (org_id, order_id)
		JOIN products p USING (org_id, product_id)
		JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
		WHERE i.org_id = $1 AND ${IN_YEAR}
		GROUP BY p.product_id, p.name, c.name
		ORDER BY revenue DESC, product LIMIT $3`,
	top_customers: `
		SELECT cu.name AS customer, cu.city,
		       count(DISTINCT o.order_id)::int AS orders, sum(${LINE_REVENUE})::float8 AS revenue
		FROM customers cu
		JOIN orders o USING (org_id, customer_id)
		JOIN order_items i USING (org_id, order_id)
		WHERE cu.org_id = $1 AND ${IN_YEAR}
		GROUP BY cu.customer_id, cu.name, cu.city
		ORDER BY revenue DESC, customer LIMIT $3`,
	revenue_by_category: `
		SELECT c.name AS category, sum(i.quantity)::int AS units, sum(${LINE_REVENUE})::float8 AS revenue
		FROM order_items i
		JOIN orders o USING (org_id, order_id)
		JOIN products p USING (org_id, product_id)
		JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
		WHERE i.org_id = $1 AND ${IN_YEAR}
		GROUP BY c.category_id, c.name ORDER BY revenue DESC, category`,
	revenue_by_city: `
		SELECT cu.city, count(DISTINCT cu.customer_id)::int AS customers,
		       sum(${LINE_REVENUE})::float8 AS revenue
		FROM customers cu
		JOIN orders o USING (org_id, customer_id)
		JOIN order_items i USING (org_id, order_id)
		WHERE cu.org_id = $1 AND ${IN_YEAR}
		GROUP BY cu.city ORDER BY revenue DESC, cu.city`,
	average_order_value: `
		SELECT count(DISTINCT o.order_id)::int AS orders,
		       coalesce(sum(${LINE_REVENUE}), 0)::float8 AS revenue,
		       round(coalesce(sum(${LINE_REVENUE}) / nullif(count(DISTINCT o.order_id), 0), 0), 2)::float8
		         AS average_order_value
		FROM orders o JOIN order_items i USING (org_id, order_id)
		WHERE o.org_id = $1 AND ${IN_YEAR}`,
	repeat_customers: `
		SELECT cu.name AS customer, cu.city, count(*)::int AS orders,
		       min(o.order_date)::text AS first_order, max(o.order_date)::text AS last_order
		FROM customers cu JOIN orders o USING (org_id, customer_id)
		WHERE cu.org_id = $1 AND ${IN_YEAR}
		GROUP BY cu.customer_id, cu.name, cu.city
		HAVING count(*) > 1
		ORDER BY orders DESC, customer`,
	products_never_sold: `
		SELECT p.name AS product, c.name AS category, p.list_price::float8 AS list_price
		FROM products p
		JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
		WHERE p.org_id = $1
		  AND NOT EXISTS (SELECT 1 FROM order_items i WHERE i.org_id = p.org_id AND i.product_id = p.product_id)
		ORDER BY product`,
	slow_movers: `
		SELECT p.name AS product, sum(i.quantity)::int AS units, sum(${LINE_REVENUE})::float8 AS revenue
		FROM order_items i
		JOIN orders o USING (org_id, order_id)
		JOIN products p USING (org_id, product_id)
		WHERE i.org_id = $1 AND ${IN_YEAR}
		GROUP BY p.product_id, p.name
		ORDER BY units, product LIMIT $3`,
	price_changes: `
		SELECT p.name AS product, p.list_price::float8 AS list_price_today,
		       min(i.unit_price)::float8 AS lowest_sale_price, max(i.unit_price)::float8 AS highest_sale_price
		FROM order_items i
		JOIN orders o USING (org_id, order_id)
		JOIN products p USING (org_id, product_id)
		WHERE i.org_id = $1 AND ${IN_YEAR}
		GROUP BY p.product_id, p.name, p.list_price
		HAVING min(i.unit_price) <> max(i.unit_price)
		ORDER BY product`,
};

export type Row = Record<string, string | number | null>;

export async function answerQuestion(
	db: Client,
	orgId: string,
	question: BusinessQuestion,
	year: number | null,
	limit: number,
): Promise<Row[]> {
	const sql = QUESTION_SQL[question];
	// Send only the parameters the query uses: Postgres refuses extra ones.
	const used = sql.includes("$3") ? 3 : sql.includes("$2") ? 2 : 1;
	const params = [orgId, year, limit].slice(0, used);
	const { rows } = await db.query<Row>(sql, params);
	return rows;
}

// ---------------------------------------------------------------- compare_designs

export const COMPARISONS = ["customer_cities", "category_names", "product_names", "total_revenue"] as const;
export type Comparison = (typeof COMPARISONS)[number];

export const COMPARISON_MEANINGS: Record<Comparison, string> = {
	customer_cities: "each customer's city (the update anomaly: one customer, two cities)",
	category_names: "the list of categories (two spellings of one category)",
	product_names: "the list of products (two products typed into one cell; a product with no sale)",
	total_revenue: "total revenue (cells holding two prices can't be added up)",
};

export interface ComparisonResult {
	flat_spreadsheet: Row[];
	normalized_tables: Row[];
	differences: string[];
}

const one = async (db: Client, sql: string, orgId: string): Promise<Row[]> =>
	(await db.query<Row>(sql, [orgId])).rows;

export async function compareDesigns(db: Client, orgId: string, comparison: Comparison): Promise<ComparisonResult> {
	switch (comparison) {
		case "customer_cities": {
			const flat = await one(
				db,
				`SELECT customer_name AS customer, string_agg(DISTINCT customer_city, ', ' ORDER BY customer_city) AS cities
				 FROM staging.flat_sales WHERE org_id = $1 GROUP BY customer_name ORDER BY customer_name`,
				orgId,
			);
			const normalized = await one(
				db,
				"SELECT name AS customer, city AS cities FROM customers WHERE org_id = $1 ORDER BY name",
				orgId,
			);
			const differences = flat
				.filter((row) => String(row.cities).includes(","))
				.map(
					(row) =>
						`${row.customer} has more than one city in the spreadsheet (${row.cities}), because the city is copied onto every row and only some rows were updated. In the customers table it is stored once: ${normalized.find((n) => n.customer === row.customer)?.cities ?? "not found"}.`,
				);
			return { flat_spreadsheet: flat, normalized_tables: normalized, differences };
		}
		case "category_names": {
			const flat = await one(
				db,
				`SELECT category, count(*)::int AS rows FROM staging.flat_sales WHERE org_id = $1
				 GROUP BY category ORDER BY category`,
				orgId,
			);
			const normalized = await one(
				db,
				"SELECT name AS category FROM categories WHERE org_id = $1 ORDER BY name",
				orgId,
			);
			const names = new Set(normalized.map((row) => row.category));
			const differences = flat
				.filter((row) => !names.has(row.category))
				.map((row) =>
					String(row.category).includes(",")
						? `"${row.category}" is two categories typed into one cell (${row.rows} rows), which breaks first normal form.`
						: `"${row.category}" (${row.rows} rows) is another spelling of a category; the categories table keeps one spelling.`,
				);
			return { flat_spreadsheet: flat, normalized_tables: normalized, differences };
		}
		case "product_names": {
			const flat = await one(
				db,
				`SELECT product_name AS product, count(*)::int AS rows FROM staging.flat_sales WHERE org_id = $1
				 GROUP BY product_name ORDER BY product_name`,
				orgId,
			);
			const normalized = await one(
				db,
				`SELECT p.name AS product,
				        (SELECT count(*)::int FROM order_items i WHERE i.org_id = p.org_id AND i.product_id = p.product_id) AS order_lines
				 FROM products p WHERE p.org_id = $1 ORDER BY p.name`,
				orgId,
			);
			const flatNames = new Set(flat.map((row) => row.product));
			const differences = [
				...flat
					.filter((row) => String(row.product).includes(","))
					.map((row) => `"${row.product}" looks like one product in the spreadsheet but is two, typed into one cell (${row.rows} rows).`),
				...normalized
					.filter((row) => !flatNames.has(row.product))
					.map((row) =>
						row.order_lines === 0
							? `${row.product} is in the products table with no sale. The spreadsheet has no place for it: every row there is a sale (the insert anomaly).`
							: `${row.product} only appears inside a two-product cell in the spreadsheet.`,
					),
			];
			return { flat_spreadsheet: flat, normalized_tables: normalized, differences };
		}
		case "total_revenue": {
			const flat = await one(
				db,
				`SELECT count(*)::int AS rows,
				        count(*) FILTER (WHERE unit_price LIKE '%,%')::int AS rows_that_cannot_be_added,
				        coalesce(sum(unit_price::numeric * quantity::int) FILTER (WHERE unit_price NOT LIKE '%,%'), 0)::float8
				          AS revenue_of_rows_that_can
				 FROM staging.flat_sales WHERE org_id = $1`,
				orgId,
			);
			const normalized = await one(
				db,
				`SELECT count(*)::int AS order_lines, coalesce(sum(quantity * unit_price), 0)::float8 AS revenue
				 FROM order_items WHERE org_id = $1`,
				orgId,
			);
			const f = flat[0] ?? {};
			const n = normalized[0] ?? {};
			const differences =
				Number(f.rows_that_cannot_be_added) > 0
					? [
							`${f.rows_that_cannot_be_added} spreadsheet rows hold two prices in one cell ("690, 165"), so SQL can't multiply them. Adding up only the other rows gives ${f.revenue_of_rows_that_can}; the normalized tables give ${n.revenue}, with nothing left out.`,
						]
					: [];
			return { flat_spreadsheet: flat, normalized_tables: normalized, differences };
		}
	}
}
