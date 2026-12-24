// Copies the demo company's sales data into another company, so a signed-in user
// sees data in Claude and ChatGPT. Used by `npm run db:seed` and by the tests.
//
// Rows are matched by their natural keys (a category's name, a customer's email,
// an order's number), never by ID, because each company gets its own new IDs.
// Running it twice changes nothing: every insert skips rows that already exist.
import type { Client } from "pg";

export const DEMO_ORG_ID = "demo-stockroom";

export async function copyDemoData(client: Client, orgId: string): Promise<void> {
	if (orgId === DEMO_ORG_ID) throw new Error("That is the demo company itself.");
	const steps = [
		`INSERT INTO staging.flat_sales
			(org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city,
			 product_name, category, unit_price, quantity)
		 SELECT $1, row_no, order_no, order_date, customer_name, customer_email, customer_city,
			 product_name, category, unit_price, quantity
		 FROM staging.flat_sales WHERE org_id = $2
		 ON CONFLICT DO NOTHING`,
		`INSERT INTO categories (org_id, name)
		 SELECT $1, name FROM categories WHERE org_id = $2 ORDER BY category_id
		 ON CONFLICT DO NOTHING`,
		`INSERT INTO customers (org_id, name, email, city)
		 SELECT $1, name, email, city FROM customers WHERE org_id = $2 ORDER BY customer_id
		 ON CONFLICT DO NOTHING`,
		`INSERT INTO products (org_id, name, category_id, list_price)
		 SELECT $1, p.name, mine.category_id, p.list_price
		 FROM products p
		 JOIN categories demo ON demo.org_id = p.org_id AND demo.category_id = p.category_id
		 JOIN categories mine ON mine.org_id = $1 AND mine.name = demo.name
		 WHERE p.org_id = $2 ORDER BY p.product_id
		 ON CONFLICT DO NOTHING`,
		`INSERT INTO orders (org_id, order_no, customer_id, order_date)
		 SELECT $1, o.order_no, mine.customer_id, o.order_date
		 FROM orders o
		 JOIN customers demo ON demo.org_id = o.org_id AND demo.customer_id = o.customer_id
		 JOIN customers mine ON mine.org_id = $1 AND mine.email = demo.email
		 WHERE o.org_id = $2 ORDER BY o.order_id
		 ON CONFLICT DO NOTHING`,
		`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
		 SELECT $1, mo.order_id, mp.product_id, i.quantity, i.unit_price
		 FROM order_items i
		 JOIN orders   o  ON o.org_id = i.org_id AND o.order_id = i.order_id
		 JOIN products p  ON p.org_id = i.org_id AND p.product_id = i.product_id
		 JOIN orders   mo ON mo.org_id = $1 AND mo.order_no = o.order_no
		 JOIN products mp ON mp.org_id = $1 AND mp.name = p.name
		 WHERE i.org_id = $2
		 ON CONFLICT DO NOTHING`,
	];
	// All or nothing: a half-copied company would give wrong answers.
	await client.query("BEGIN");
	try {
		for (const sql of steps) await client.query(sql, [orgId, DEMO_ORG_ID]);
		await client.query("COMMIT");
	} catch (error) {
		await client.query("ROLLBACK");
		throw error;
	}
}
