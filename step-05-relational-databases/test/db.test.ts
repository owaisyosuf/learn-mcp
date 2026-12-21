// The Worker talks to a real Postgres: the Neon test branch (TEST_DATABASE_URL), which
// vitest.config.ts migrates before the tests start. Not a mock: a mock would accept a
// wrong SQL statement, Postgres refuses it.
//
// These tests also pin down the problems in the flat spreadsheet (migration 0001),
// which migrations 0002 onward fix.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { withDb } from "../src/db.ts";

const hasDb = env.DATABASE_URL !== "";
if (!hasDb) console.warn("TEST_DATABASE_URL is not set, so the database tests are skipped.");

describe.skipIf(!hasDb)("Neon, from inside the Workers runtime", () => {
	it("connects with pg and reads the flat sales sheet", async () => {
		const count = await withDb(env.DATABASE_URL, async (db) => {
			const { rows } = await db.query<{ n: number }>(
				"SELECT count(*)::int AS n FROM staging.flat_sales",
			);
			return rows[0]!.n;
		});
		expect(count).toBe(142);
	});

	it("passes values as parameters, so a quote in a name can't break the SQL", async () => {
		const rows = await withDb(env.DATABASE_URL, async (db) => {
			const result = await db.query("SELECT 1 FROM staging.flat_sales WHERE customer_name = $1", [
				"Ali's Traders'; DROP TABLE staging.flat_sales; --",
			]);
			return result.rows;
		});
		expect(rows).toEqual([]);
	});

	it("update anomaly: one customer, two cities", async () => {
		const rows = await withDb(env.DATABASE_URL, async (db) => {
			const result = await db.query<{ customer_name: string; cities: string[] }>(`
				SELECT customer_name, array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities
				FROM staging.flat_sales
				GROUP BY customer_name
				HAVING count(DISTINCT customer_city) > 1`);
			return result.rows;
		});
		expect(rows).toEqual([{ customer_name: "Ali Traders", cities: ["Karachi", "Lahore"] }]);
	});

	it("first normal form is broken: some cells hold two products", async () => {
		const count = await withDb(env.DATABASE_URL, async (db) => {
			const { rows } = await db.query<{ n: number }>(
				"SELECT count(*)::int AS n FROM staging.flat_sales WHERE product_name LIKE '%,%'",
			);
			return rows[0]!.n;
		});
		expect(count).toBe(4);
	});

	it("delete anomaly: Bilal Store lives in one row only", async () => {
		const count = await withDb(env.DATABASE_URL, async (db) => {
			const { rows } = await db.query<{ n: number }>(
				"SELECT count(*)::int AS n FROM staging.flat_sales WHERE customer_name = $1",
				["Bilal Store"],
			);
			return rows[0]!.n;
		});
		expect(count).toBe(1);
	});
});
