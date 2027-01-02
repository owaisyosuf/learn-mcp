// The SQL behind list_orders, get_sales_summary and create_order.
//
// As in sales.ts, every statement is fixed and $1 is always the signed-in user's
// company, from the verified token. The model sends only values, never SQL.
// Row-level security checks the company again, but every query still names it: two guards.
import type { Client } from "pg";
import { recordOrderEvents } from "./events.ts";
import { LINE_REVENUE } from "./sales.ts";
import { type CreatedOrder, type OrderForm, SUMMARY_GROUPS } from "./widget-data.ts";

// The filters both read tools share. null means "don't filter on this".
export interface OrderFilters {
	from: string | null; // YYYY-MM-DD, included
	to: string | null; // YYYY-MM-DD, included
	customer: string | null; // part of a name
	product: string | null; // part of a name
}

// $1 company, $2 from, $3 to, $4 customer, $5 product.
// position() looks for plain text, so a % or _ in the search has no special meaning.
const FILTERS = `
	o.org_id = $1
	AND ($2::date IS NULL OR o.order_date >= $2)
	AND ($3::date IS NULL OR o.order_date <= $3)
	AND ($4::text IS NULL OR position(lower($4) IN lower(cu.name)) > 0)`;

const filterValues = (orgId: string, f: OrderFilters) => [orgId, f.from, f.to, f.customer, f.product];

// --------------------------------------------------------------------- list_orders

// A cursor is a bookmark: the date and ID of the last order on the page. The next
// page starts right after it. A page number would skip or repeat orders whenever
// someone adds one between two pages, and gets slower the deeper you go.
interface Bookmark {
	date: string;
	id: string;
}

export const encodeCursor = (mark: Bookmark) => btoa(`${mark.date}|${mark.id}`);

// Returns undefined for anything we didn't make ourselves.
export function decodeCursor(cursor: string): Bookmark | undefined {
	let text: string;
	try {
		text = atob(cursor);
	} catch {
		return undefined;
	}
	const match = text.match(/^(\d{4}-\d{2}-\d{2})\|(\d{1,18})$/);
	if (!match || Number.isNaN(Date.parse(match[1]!))) return undefined;
	return { date: match[1]!, id: match[2]! };
}

export interface OrderSummary {
	order_no: string;
	order_date: string;
	customer: string;
	city: string;
	items: string[];
	total: number;
}

export async function listOrders(
	db: Client,
	orgId: string,
	filters: OrderFilters,
	after: Bookmark | null,
	limit: number,
): Promise<{ orders: OrderSummary[]; next_cursor: string | null }> {
	// "page" picks the orders first, so only one page of items is ever read.
	// It asks for one order more than the page holds: if it comes back, there is a next page.
	const { rows } = await db.query<OrderSummary & { order_id: string }>(
		`WITH page AS (
			SELECT o.org_id, o.order_id, o.order_no, o.order_date, cu.name AS customer, cu.city
			FROM orders o JOIN customers cu USING (org_id, customer_id)
			WHERE ${FILTERS}
			  AND ($5::text IS NULL OR EXISTS (
				SELECT 1 FROM order_items i JOIN products p USING (org_id, product_id)
				WHERE i.org_id = o.org_id AND i.order_id = o.order_id
				  AND position(lower($5) IN lower(p.name)) > 0))
			  AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::bigint))
			ORDER BY o.order_date DESC, o.order_id DESC
			LIMIT $8
		 )
		 SELECT page.order_id::text, page.order_no, page.order_date::text, page.customer, page.city,
		        array_agg(i.quantity || ' x ' || p.name || ' @ ' || i.unit_price ORDER BY p.name) AS items,
		        sum(${LINE_REVENUE})::float8 AS total
		 FROM page
		 JOIN order_items i USING (org_id, order_id)
		 JOIN products p USING (org_id, product_id)
		 WHERE page.org_id = $1
		 GROUP BY page.order_id, page.order_no, page.order_date, page.customer, page.city
		 ORDER BY page.order_date DESC, page.order_id DESC`,
		[...filterValues(orgId, filters), after?.date ?? null, after?.id ?? null, limit + 1],
	);
	const shown = rows.slice(0, limit);
	const last = shown.at(-1);
	return {
		orders: shown.map(({ order_id: _id, ...order }) => order),
		next_cursor: rows.length > limit && last ? encodeCursor({ date: last.order_date, id: last.order_id }) : null,
	};
}

// --------------------------------------------------------------- get_sales_summary

export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

// What each choice groups by. Customers are grouped by ID, because two shops can
// share a name; "best first" for products and customers, newest first for months.
const GROUPING: Record<SummaryGroup, { name: string; by: string; order: string }> = {
	month: { name: "to_char(o.order_date, 'YYYY-MM')", by: "to_char(o.order_date, 'YYYY-MM')", order: "name DESC" },
	product: { name: "p.name", by: "p.product_id, p.name", order: "revenue DESC, name" },
	customer: { name: "cu.name", by: "cu.customer_id, cu.name", order: "revenue DESC, name" },
};

const SALES_LINES = `
	FROM orders o
	JOIN customers cu USING (org_id, customer_id)
	JOIN order_items i USING (org_id, order_id)
	JOIN products p USING (org_id, product_id)
	WHERE ${FILTERS}
	  AND ($5::text IS NULL OR position(lower($5) IN lower(p.name)) > 0)`;

const TOTALS = `count(DISTINCT o.order_id)::int AS orders,
	coalesce(sum(i.quantity), 0)::int AS units,
	coalesce(sum(${LINE_REVENUE}), 0)::float8 AS revenue`;

export interface Totals {
	orders: number;
	units: number;
	revenue: number;
}

export async function salesSummary(
	db: Client,
	orgId: string,
	group: SummaryGroup,
	filters: OrderFilters,
	limit: number,
): Promise<{ rows: (Totals & { name: string })[]; total: Totals; groups_not_shown: number }> {
	const { name, by, order } = GROUPING[group];
	const values = filterValues(orgId, filters);
	const groups = await db.query<Totals & { name: string; groups: number }>(
		`SELECT ${name} AS name, ${TOTALS}, count(*) OVER ()::int AS groups
		 ${SALES_LINES}
		 GROUP BY ${by} ORDER BY ${order} LIMIT $6`,
		[...values, limit],
	);
	// Counted separately: one order with two products belongs to two product groups, so
	// adding up the groups' orders would count it twice.
	const total = await db.query<Totals>(`SELECT ${TOTALS} ${SALES_LINES}`, values);
	return {
		rows: groups.rows.map(({ groups: _groups, ...row }) => row),
		total: total.rows[0]!,
		groups_not_shown: (groups.rows[0]?.groups ?? 0) - groups.rows.length,
	};
}

// ----------------------------------------------------------------- open_order_form

// The most names the form's lists hold: enough for a small distributor, small enough for a chat.
export const FORM_LIST_LIMIT = 200;

// What the order form needs: this company's customers and products, and whatever the user
// already said, matched to them. It only reads.
export async function orderFormData(
	db: Client,
	orgId: string,
	said: { customer: string | null; items: { product: string; quantity: number }[] },
): Promise<Omit<OrderForm, "currency">> {
	// The ones the user named come first, so a long list can't cut them off.
	const customers = await db.query<OrderForm["customers"][number]>(
		`SELECT name, email, city FROM customers WHERE org_id = $1
		 ORDER BY (lower(name) = lower($2::text) OR lower(email) = lower($2::text)) IS TRUE DESC, name, email LIMIT $3`,
		[orgId, said.customer, FORM_LIST_LIMIT + 1],
	);
	const products = await db.query<OrderForm["products"][number]>(
		`SELECT name, list_price::float8 AS price FROM products WHERE org_id = $1
		 ORDER BY lower(name) = ANY($2::text[]) DESC, name LIMIT $3`,
		[orgId, said.items.map((item) => item.product.toLowerCase()), FORM_LIST_LIMIT + 1],
	);
	const byName = <T extends { name: string }>(rows: T[]) => rows.slice(0, FORM_LIST_LIMIT).sort((a, b) => a.name.localeCompare(b.name));
	const form = { customers: byName(customers.rows), products: byName(products.rows) };

	const not_found: string[] = [];
	const wanted = said.customer?.toLowerCase();
	const matches = form.customers.filter((c) => c.name.toLowerCase() === wanted || c.email.toLowerCase() === wanted);
	if (said.customer && matches.length === 0) not_found.push(said.customer);

	const items: OrderForm["prefill"]["items"] = [];
	for (const { product, quantity } of said.items) {
		const match = form.products.find((p) => p.name.toLowerCase() === product.toLowerCase());
		if (!match) not_found.push(product);
		else if (!items.some((item) => item.product === match.name)) items.push({ product: match.name, quantity });
	}
	return {
		...form,
		more_customers: customers.rows.length > FORM_LIST_LIMIT,
		more_products: products.rows.length > FORM_LIST_LIMIT,
		// Two customers with one name: leave it empty, so the user picks.
		prefill: { customer: matches.length === 1 ? matches[0]!.email : null, items, not_found },
	};
}

// -------------------------------------------------------------------- create_order

// A mistake in the request that the model can fix. Nothing has been saved.
export class OrderProblem extends Error {}

export interface NewOrder {
	customer: string; // the full name, or the email
	items: { product: string; quantity: number }[];
}

// Runs inside forTenant's transaction: the order and all its items are saved together,
// or, if anything here throws, not at all.
export async function createOrder(
	db: Client,
	orgId: string,
	userId: string,
	order: NewOrder,
	draftId: string | null = null,
): Promise<CreatedOrder> {
	// One order at a time per company, so two people can't be given the same number.
	// The lock ends by itself with the transaction; other companies don't wait.
	await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 6))", [`order-number:${orgId}`]);

	// A draft becomes one order, however often it is submitted. Checked after the lock, so of two
	// submits at the same moment the second one finds the first one's order.
	if (draftId) {
		const { rows } = await db.query<{ order_id: string }>(
			"SELECT order_id FROM orders WHERE org_id = $1 AND draft_id = $2",
			[orgId, draftId],
		);
		if (rows[0]) return savedOrder(db, orgId, rows[0].order_id);
	}

	const customers = await db.query<{ customer_id: string; name: string; email: string }>(
		`SELECT customer_id, name, email FROM customers
		 WHERE org_id = $1 AND (lower(name) = lower($2) OR lower(email) = lower($2))
		 ORDER BY email LIMIT 5`,
		[orgId, order.customer],
	);
	if (customers.rows.length === 0) {
		throw new OrderProblem(
			`No customer called "${order.customer}". Use the full name or email of an existing customer: ${await names(db, orgId, "customers")}.`,
		);
	}
	if (customers.rows.length > 1) {
		throw new OrderProblem(
			`More than one customer is called "${order.customer}". Ask the user which one, then use the email: ${customers.rows.map((c) => c.email).join(", ")}.`,
		);
	}
	const customer = customers.rows[0]!;

	const lines: { product_id: string; quantity: number }[] = [];
	for (const item of order.items) {
		const { rows } = await db.query<{ product_id: string }>(
			"SELECT product_id FROM products WHERE org_id = $1 AND lower(name) = lower($2) ORDER BY name = $2 DESC LIMIT 1",
			[orgId, item.product],
		);
		if (!rows[0]) {
			throw new OrderProblem(
				`No product called "${item.product}". Use the exact name of an existing product: ${await names(db, orgId, "products")}.`,
			);
		}
		if (lines.some((line) => line.product_id === rows[0]!.product_id)) {
			throw new OrderProblem(`"${item.product}" is listed twice. Send each product once, with the total quantity.`);
		}
		lines.push({ product_id: rows[0].product_id, quantity: item.quantity });
	}

	// The next number after this company's highest SO-number, and today's date in Pakistan.
	const { rows: orders } = await db.query<{ order_id: string }>(
		`INSERT INTO orders (org_id, order_no, customer_id, order_date, created_by, draft_id)
		 SELECT $1,
		        'SO-' || (coalesce(max(substring(order_no FROM '^SO-([0-9]{1,15})$')::bigint), 1000) + 1),
		        $2::bigint, (now() AT TIME ZONE 'Asia/Karachi')::date, $3::text, $4::text
		 FROM orders WHERE org_id = $1
		 RETURNING order_id`,
		[orgId, customer.customer_id, userId, draftId],
	);
	const saved = orders[0]!;

	// The price is copied from the catalog by the database itself. The model never sends one.
	await db.query(
		`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
		 SELECT p.org_id, $2, p.product_id, line.quantity, p.list_price
		 FROM unnest($3::bigint[], $4::int[]) AS line (product_id, quantity)
		 JOIN products p ON p.org_id = $1 AND p.product_id = line.product_id`,
		[orgId, saved.order_id, lines.map((l) => l.product_id), lines.map((l) => l.quantity)],
	);

	const created = await savedOrder(db, orgId, saved.order_id);
	if (created.items.length !== lines.length) throw new Error("not every order line was saved");
	// In the same transaction: the order and its event are saved together, or neither is.
	await recordOrderEvents(db, orgId, userId, created);
	return created;
}

// Report what the database saved, not what we meant to save.
async function savedOrder(db: Client, orgId: string, orderId: string): Promise<CreatedOrder> {
	const { rows: orders } = await db.query<{ order_no: string; order_date: string; customer: string }>(
		`SELECT o.order_no, o.order_date::text, cu.name AS customer
		 FROM orders o JOIN customers cu USING (org_id, customer_id) WHERE o.org_id = $1 AND o.order_id = $2`,
		[orgId, orderId],
	);
	const { rows: items } = await db.query<CreatedOrder["items"][number]>(
		`SELECT p.name AS product, i.quantity, i.unit_price::float8 AS unit_price, (${LINE_REVENUE})::float8 AS line_total
		 FROM order_items i JOIN products p USING (org_id, product_id)
		 WHERE i.org_id = $1 AND i.order_id = $2 ORDER BY p.name`,
		[orgId, orderId],
	);
	return {
		...orders[0]!,
		items,
		total: items.reduce((sum, item) => sum + item.line_total, 0),
	};
}

// Up to 20 names from the caller's own company, so the model can correct itself.
async function names(db: Client, orgId: string, table: "customers" | "products"): Promise<string> {
	const { rows } = await db.query<{ name: string }>(
		`SELECT name FROM ${table} WHERE org_id = $1 ORDER BY name LIMIT 20`,
		[orgId],
	);
	return rows.map((row) => row.name).join(", ") || "(none yet)";
}
