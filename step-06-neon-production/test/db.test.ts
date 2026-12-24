// These tests talk to a real Postgres: the Neon test branch (TEST_DATABASE_URL), which
// vitest.config.ts migrates before the tests start. Not a mock: a mock would accept a
// wrong SQL statement, Postgres refuses it.
//
// These tests also pin down the problems in the flat spreadsheet (migration 0001),
// and check that migrations 0002 to 0004 fix them without losing a sale.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { withDb } from "../src/db.ts";

const hasDb = env.OWNER_DATABASE_URL !== "";
if (!hasDb) console.warn("TEST_DATABASE_URL is not set, so the database tests are skipped.");

describe.skipIf(!hasDb)("Neon, from inside the Workers runtime", () => {
	it("connects with pg and reads the flat sales sheet", async () => {
		const count = await withDb(env.OWNER_DATABASE_URL, async (db) => {
			const { rows } = await db.query<{ n: number }>(
				"SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id = 'demo-stockroom'",
			);
			return rows[0]!.n;
		});
		expect(count).toBe(142);
	});

	it("passes values as parameters, so a quote in a name can't break the SQL", async () => {
		const rows = await withDb(env.OWNER_DATABASE_URL, async (db) => {
			const result = await db.query("SELECT 1 FROM staging.flat_sales WHERE customer_name = $1", [
				"Ali's Traders'; DROP TABLE staging.flat_sales; --",
			]);
			return result.rows;
		});
		expect(rows).toEqual([]);
	});

	it("update anomaly: one customer, two cities", async () => {
		const rows = await withDb(env.OWNER_DATABASE_URL, async (db) => {
			const result = await db.query<{ customer_name: string; cities: string[] }>(`
				SELECT customer_name, array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities
				FROM staging.flat_sales
				WHERE org_id = 'demo-stockroom'
				GROUP BY customer_name
				HAVING count(DISTINCT customer_city) > 1`);
			return result.rows;
		});
		expect(rows).toEqual([{ customer_name: "Ali Traders", cities: ["Karachi", "Lahore"] }]);
	});

	it("first normal form is broken: some cells hold two products", async () => {
		const count = await withDb(env.OWNER_DATABASE_URL, async (db) => {
			const { rows } = await db.query<{ n: number }>(
				"SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id = 'demo-stockroom' AND product_name LIKE '%,%'",
			);
			return rows[0]!.n;
		});
		expect(count).toBe(4);
	});

	it("delete anomaly: Bilal Store lives in one row only", async () => {
		const count = await withDb(env.OWNER_DATABASE_URL, async (db) => {
			const { rows } = await db.query<{ n: number }>(
				"SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id = 'demo-stockroom' AND customer_name = $1",
				["Bilal Store"],
			);
			return rows[0]!.n;
		});
		expect(count).toBe(1);
	});
});

// One number, read with one fixed query.
async function one(sql: string, params: unknown[] = []): Promise<unknown> {
	return withDb(env.OWNER_DATABASE_URL, async (db) => {
		const { rows } = await db.query<{ v: unknown }>(sql, params);
		return rows[0]?.v;
	});
}

// Runs a statement that should fail inside a transaction that is always rolled
// back, and returns the error message.
async function refusal(sql: string): Promise<string> {
	return withDb(env.OWNER_DATABASE_URL, async (db) => {
		await db.query("BEGIN");
		try {
			await db.query(sql);
			return "no error";
		} catch (error) {
			return (error as Error).message;
		} finally {
			await db.query("ROLLBACK");
		}
	});
}

const DEMO = "demo-stockroom";

describe.skipIf(!hasDb)("the normalized design (migrations 0002 to 0004)", () => {
	it("1NF: splits the four two-product cells, 142 rows become 146 lines", async () => {
		expect(await one("SELECT count(*)::int AS v FROM staging.sales_1nf WHERE org_id = $1", [DEMO])).toBe(146);
		expect(await one("SELECT count(*)::int AS v FROM order_items WHERE org_id = $1", [DEMO])).toBe(146);
	});

	it("loses no sale: revenue is the same before and after", async () => {
		// The oracle: the spreadsheet's own numbers, multiplied out in the 1NF copy.
		const before = await one(
			"SELECT sum(unit_price * quantity)::text AS v FROM staging.sales_1nf WHERE org_id = $1",
			[DEMO],
		);
		const after = await one(
			"SELECT sum(unit_price * quantity)::text AS v FROM order_items WHERE org_id = $1",
			[DEMO],
		);
		expect(after).toBe(before);
		expect(after).toBe("790555.00");
	});

	it("update anomaly fixed: Ali Traders has one city, from the latest order", async () => {
		expect(
			await one("SELECT city AS v FROM customers WHERE org_id = $1 AND name = 'Ali Traders'", [DEMO]),
		).toBe("Karachi");
		expect(await one("SELECT count(*)::int AS v FROM customers WHERE org_id = $1", [DEMO])).toBe(10);
	});

	it("one spelling per category: no 'Oil & Ghee' left", async () => {
		expect(
			await one("SELECT count(*)::int AS v FROM categories WHERE org_id = $1 AND name = 'Oil & Ghee'", [DEMO]),
		).toBe(0);
	});

	it("insert anomaly fixed: Daal Chana exists with no sale", async () => {
		expect(
			await one(
				`SELECT count(*)::int AS v FROM products p
				 WHERE p.org_id = $1 AND p.name = 'Daal Chana 1kg'
				 AND NOT EXISTS (SELECT 1 FROM order_items i WHERE i.org_id = p.org_id AND i.product_id = p.product_id)`,
				[DEMO],
			),
		).toBe(1);
	});

	it("keeps the sale price on purpose: old basmati lines stay at 1450", async () => {
		const prices = await withDb(env.OWNER_DATABASE_URL, async (db) => {
			const { rows } = await db.query<{ list_price: string; sold_at: string[] }>(
				`SELECT p.list_price, array_agg(DISTINCT i.unit_price::text ORDER BY i.unit_price::text) AS sold_at
				 FROM products p JOIN order_items i USING (org_id, product_id)
				 WHERE p.org_id = $1 AND p.name = 'Basmati Rice 5kg' GROUP BY p.list_price`,
				[DEMO],
			);
			return rows;
		});
		expect(prices).toEqual([{ list_price: "1550.00", sold_at: ["1450.00", "1550.00"] }]);
	});

	it("delete anomaly fixed: a customer with orders can't be deleted", async () => {
		expect(
			await refusal(`DELETE FROM customers WHERE org_id = '${DEMO}' AND name = 'Bilal Store'`),
		).toContain("foreign key");
	});

	it("the database itself refuses a negative quantity", async () => {
		expect(
			await refusal(`UPDATE order_items SET quantity = -3 WHERE org_id = '${DEMO}'`),
		).toContain("order_items_quantity_check");
	});

	it("no row can point at another company's row", async () => {
		// An order for a made-up company, pointing at a demo customer's ID.
		expect(
			await refusal(
				`INSERT INTO orders (org_id, order_no, customer_id, order_date)
				 SELECT 'some-other-company', 'SO-9999', customer_id, '2026-12-01'
				 FROM customers WHERE org_id = '${DEMO}' LIMIT 1`,
			),
		).toContain("foreign key");
	});
});

// Deletes every company this test made, children first, so the test branch doesn't grow.
async function removeTestCompanies(): Promise<void> {
	await withDb(env.OWNER_DATABASE_URL, async (db) => {
		for (const table of ["order_items", "orders", "products", "customers", "categories", "staging.flat_sales"]) {
			await db.query(`DELETE FROM ${table} WHERE org_id LIKE 'test-seed-%'`);
		}
	});
}

describe.skipIf(!hasDb)("copying the demo data into a company (npm run db:seed)", () => {
	it("gives the company its own copy, and running it twice changes nothing", async () => {
		await removeTestCompanies(); // left over from a run that stopped half-way
		const orgId = `test-seed-${crypto.randomUUID()}`;
		const { copyDemoData } = await import("../db/seed-demo.ts");
		await withDb(env.OWNER_DATABASE_URL, (db) => copyDemoData(db, orgId));
		await withDb(env.OWNER_DATABASE_URL, (db) => copyDemoData(db, orgId));

		expect(await one("SELECT count(*)::int AS v FROM orders WHERE org_id = $1", [orgId])).toBe(77);
		expect(await one("SELECT count(*)::int AS v FROM order_items WHERE org_id = $1", [orgId])).toBe(146);
		expect(
			await one("SELECT sum(unit_price * quantity)::text AS v FROM order_items WHERE org_id = $1", [orgId]),
		).toBe("790555.00");
		// The demo company is untouched.
		expect(await one("SELECT count(*)::int AS v FROM orders WHERE org_id = $1", [DEMO])).toBe(77);

		await removeTestCompanies();
	});
});
