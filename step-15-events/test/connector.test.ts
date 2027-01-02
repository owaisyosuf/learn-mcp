// What the server's own role may and may not do. These tests log in exactly as the
// Worker does, through the HYPERDRIVE binding, and every attempt is rolled back.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { inTenant, withDb } from "../src/db.ts";

const hasDb = env.OWNER_DATABASE_URL !== "";
const TABLES = ["categories", "customers", "products", "orders", "order_items", "policy_documents", "policy_passages"];

const asConnector = <T>(work: Parameters<typeof withDb<T>>[1]) =>
	withDb(env.HYPERDRIVE.connectionString, work);

// Tries each statement as company "test-connector" and returns Postgres's error codes ("no error" if it was allowed).
async function refusals(statements: string[]): Promise<Record<string, string>> {
	return asConnector(async (db) => {
		const codes: Record<string, string> = {};
		for (const sql of statements) {
			await inTenant(db, "test-connector", async () => {
				await db.query(sql);
				codes[sql] = "no error";
				throw new Error("allowed, now undo it");
			}).catch((error: { code?: string }) => {
				codes[sql] ??= error.code ?? "unknown";
			});
		}
		return codes;
	});
}

const PERMISSION_DENIED = "42501";

describe.skipIf(!hasDb)("the connector role (migration 0005)", () => {
	it("is who the Worker logs in as, and it can't bypass row-level security", async () => {
		const role = await asConnector(async (db) => {
			const { rows } = await db.query(
				"SELECT rolname, rolbypassrls, rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = current_user",
			);
			return rows[0];
		});
		expect(role).toEqual({
			rolname: "sales_connector",
			rolbypassrls: false,
			rolsuper: false,
			rolcreaterole: false,
			rolcreatedb: false,
		});
	});

	it("belongs to no other role, so it can't borrow BYPASSRLS from one", async () => {
		const count = await asConnector(async (db) => {
			const { rows } = await db.query<{ n: number }>(
				"SELECT count(*)::int AS n FROM pg_auth_members WHERE member = (SELECT oid FROM pg_roles WHERE rolname = current_user)",
			);
			return rows[0]!.n;
		});
		expect(count).toBe(0);
	});

	it("can read and write rows in every business table", async () => {
		const statements = TABLES.flatMap((table) => [
			`SELECT * FROM ${table} LIMIT 1`,
			`UPDATE ${table} SET org_id = org_id WHERE false`,
			`DELETE FROM ${table} WHERE false`,
		]);
		statements.push("INSERT INTO categories (org_id, name) VALUES ('test-connector', 'Tea')");
		expect(await refusals(statements)).toEqual(Object.fromEntries(statements.map((sql) => [sql, "no error"])));
	});

	it("can't change the schema, empty a table, write staging or read tables no tool needs", async () => {
		const statements = [
			"CREATE TABLE public.mine (id int)",
			"CREATE SCHEMA mine",
			"ALTER TABLE orders ADD COLUMN note text",
			"DROP TABLE order_items",
			"DELETE FROM staging.flat_sales WHERE false",
			"SELECT * FROM staging.sales_1nf",
			"SELECT * FROM schema_migrations",
			// Its own tier is not the server's to change.
			"INSERT INTO tenants (org_id, tier, database_binding) VALUES ('test-connector', 'shared', 'HYPERDRIVE')",
			"UPDATE tenants SET tier = tier WHERE false",
			"DELETE FROM tenants WHERE false",
			"DELETE FROM company_settings WHERE false",
			"TRUNCATE company_settings",
			"DELETE FROM company_playbook WHERE false",
			"TRUNCATE company_playbook",
			...TABLES.map((table) => `TRUNCATE ${table} CASCADE`),
		];
		expect(await refusals(statements)).toEqual(
			Object.fromEntries(statements.map((sql) => [sql, PERMISSION_DENIED])),
		);
	});
});
