// Copies the demo company's sales data into another company, so a signed-in user
// sees data in Claude and ChatGPT. Used by `npm run db:seed` and by the tests.
//
// Row-level security shows one company at a time (migration 0007), so the copy has two
// halves: read everything as the demo company, then write it as the new one.
//
// Rows are matched by their natural keys (a category's name, a customer's email,
// an order's number), never by ID, because each company gets its own new IDs.
// Running it twice changes nothing: every insert skips rows that already exist.
import type { Client } from "pg";
import { inTenant } from "../src/db.ts";

export const DEMO_ORG_ID = "demo-stockroom";

// Parents before children, so every foreign key has something to point at.
// Each "read" gives rows without IDs or company; each "write" adds the new company ($1)
// and looks up its IDs. Prices travel as text, so no digit is lost on the way.
const TABLES = [
	{
		read: `SELECT row_no, order_no, order_date::text, customer_name, customer_email, customer_city,
		              product_name, category, unit_price, quantity
		       FROM staging.flat_sales WHERE org_id = $1`,
		write: `INSERT INTO staging.flat_sales
			(org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city,
			 product_name, category, unit_price, quantity)
			SELECT $1, r.* FROM jsonb_to_recordset($2) AS r
				(row_no int, order_no text, order_date date, customer_name text, customer_email text,
				 customer_city text, product_name text, category text, unit_price text, quantity text)
			ON CONFLICT DO NOTHING`,
	},
	{
		read: "SELECT name FROM categories WHERE org_id = $1 ORDER BY category_id",
		write: `INSERT INTO categories (org_id, name)
			SELECT $1, r.name FROM jsonb_to_recordset($2) AS r (name text)
			ON CONFLICT DO NOTHING`,
	},
	{
		read: "SELECT name, email, city FROM customers WHERE org_id = $1 ORDER BY customer_id",
		write: `INSERT INTO customers (org_id, name, email, city)
			SELECT $1, r.* FROM jsonb_to_recordset($2) AS r (name text, email text, city text)
			ON CONFLICT DO NOTHING`,
	},
	{
		read: `SELECT p.name, c.name AS category, p.list_price::text, p.description
		       FROM products p JOIN categories c USING (org_id, category_id)
		       WHERE p.org_id = $1 ORDER BY p.product_id`,
		write: `INSERT INTO products (org_id, name, category_id, list_price, description)
			SELECT $1, r.name, c.category_id, r.list_price, r.description
			FROM jsonb_to_recordset($2) AS r (name text, category text, list_price numeric, description text)
			JOIN categories c ON c.org_id = $1 AND c.name = r.category
			ON CONFLICT DO NOTHING`,
	},
	{
		read: `SELECT o.order_no, cu.email, o.order_date::text
		       FROM orders o JOIN customers cu USING (org_id, customer_id)
		       WHERE o.org_id = $1 ORDER BY o.order_id`,
		write: `INSERT INTO orders (org_id, order_no, customer_id, order_date)
			SELECT $1, r.order_no, cu.customer_id, r.order_date
			FROM jsonb_to_recordset($2) AS r (order_no text, email text, order_date date)
			JOIN customers cu ON cu.org_id = $1 AND cu.email = r.email
			ORDER BY r.order_no
			ON CONFLICT DO NOTHING`,
	},
	{
		read: `SELECT o.order_no, p.name AS product, i.quantity, i.unit_price::text
		       FROM order_items i JOIN orders o USING (org_id, order_id) JOIN products p USING (org_id, product_id)
		       WHERE i.org_id = $1`,
		write: `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
			SELECT $1, o.order_id, p.product_id, r.quantity, r.unit_price
			FROM jsonb_to_recordset($2) AS r (order_no text, product text, quantity int, unit_price numeric)
			JOIN orders   o ON o.org_id = $1 AND o.order_no = r.order_no
			JOIN products p ON p.org_id = $1 AND p.name = r.product
			ON CONFLICT DO NOTHING`,
	},
];

export async function copyDemoData(client: Client, orgId: string): Promise<void> {
	if (orgId === DEMO_ORG_ID) throw new Error("That is the demo company itself.");
	const copies = await inTenant(client, DEMO_ORG_ID, async (db) => {
		const read = [];
		for (const table of TABLES) read.push((await db.query(table.read, [DEMO_ORG_ID])).rows);
		return read;
	});
	// One transaction, all or nothing: a half-copied company would give wrong answers.
	await inTenant(client, orgId, async (db) => {
		for (const [i, table] of TABLES.entries()) {
			await db.query(table.write, [orgId, JSON.stringify(copies[i])]);
		}
	});
}
