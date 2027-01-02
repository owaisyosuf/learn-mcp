// THE DATA MATRIX (book lesson 19.12): act as one company against every table and every
// tool, and find nothing of another company's.
//
// Alpha and Beta both have data. Everything of Beta's says SECRET. Everything here runs
// the way the server does: as sales_connector, through the HYPERDRIVE binding.
//
// Each check also proves that Alpha DOES see her own rows. Without that, a server that
// always answers "nothing" would pass.
import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../db/seed-demo.ts";
import { inTenant, withDb } from "../src/db.ts";
import { testEmbedder } from "../src/embeddings.ts";
import { embedDocument, saveDocument, splitPolicy } from "../src/policies.ts";
import { BUSINESS_QUESTIONS, COMPARISONS } from "../src/sales.ts";
import { SUMMARY_GROUPS } from "../src/widget-data.ts";
import { connectTestUser, type TestUser } from "./auth-helpers.ts";
import { call, embedProducts, markAsSecret, removeCompanies, textOf, toolNames } from "./mcp-helpers.ts";

const hasDb = env.OWNER_DATABASE_URL !== "";
const asConnector = <T>(work: (db: Client) => Promise<T>) => withDb(env.HYPERDRIVE.connectionString, work);

// Tries one statement as a company and always undoes it. Says how it ended.
async function attempt(db: Client, orgId: string, sql: string, params: unknown[]): Promise<string> {
	let outcome = "";
	await inTenant(db, orgId, async () => {
		const { rowCount } = await db.query(sql, params);
		outcome = `${rowCount} rows`;
		throw new Error("undo");
	}).catch((error: Error) => {
		if (!outcome) outcome = error.message.includes("row-level security") ? "refused by RLS" : `other error: ${error.message}`;
	});
	return outcome;
}

let alpha: TestUser;
let beta: TestUser;
// Read from the database, not typed here, so a table added later is covered by itself.
let tables: { name: string; writable: boolean; rls: boolean; forced: boolean }[] = [];

describe.skipIf(!hasDb)("data matrix", () => {
	beforeAll(async () => {
		[alpha, beta] = await Promise.all([
			connectTestUser("alpha.matrix@example.com"),
			connectTestUser("beta.matrix@example.com"),
		]);
		await Promise.all(
			[alpha, beta].map((user) => withDb(env.OWNER_DATABASE_URL, (db) => copyDemoData(db, user.orgId))),
		);
		// Both on the tenants list too, so that table is checked like the others.
		await withDb(env.OWNER_DATABASE_URL, (db) =>
			db.query("INSERT INTO tenants (org_id, tier, database_binding) SELECT unnest($1::text[]), 'shared', 'HYPERDRIVE'", [
				[alpha.orgId, beta.orgId],
			]),
		);
		await withDb(env.OWNER_DATABASE_URL, (db) =>
			db.query(
				`INSERT INTO company_settings (org_id, currency, sales_threshold, updated_by)
				 VALUES ($1, 'AED', 1000, 'test'), ($2, 'QAR', 987654, 'SECRET')`,
				[alpha.orgId, beta.orgId],
			),
		);
		await withDb(env.OWNER_DATABASE_URL, (db) =>
			db.query(
				`INSERT INTO company_playbook (org_id, monthly_sales_target, product_terms, updated_by)
				 VALUES ($1, 250000, '{"Rice is sold in cartons"}', 'test'), ($2, 987654, '{"SECRET term"}', 'SECRET')`,
				[alpha.orgId, beta.orgId],
			),
		);
		await withDb(env.OWNER_DATABASE_URL, async (db) => {
			await db.query(
				`INSERT INTO imports (org_id, import_id, created_by, total_rows, rows_hash)
				 VALUES ($1, 'alpha-import', 'test', 1, repeat('a', 64)), ($2, 'SECRET-import', 'SECRET', 1, repeat('b', 64))`,
				[alpha.orgId, beta.orgId],
			);
			await db.query(
				"INSERT INTO import_failures (org_id, import_id, row_no, reason) VALUES ($1, 'alpha-import', 2, 'test'), ($2, 'SECRET-import', 2, 'SECRET')",
				[alpha.orgId, beta.orgId],
			);
		});
		await withDb(env.OWNER_DATABASE_URL, async (db) => {
			for (const [{ orgId }, name] of [[alpha, "alpha"], [beta, "SECRET"]] as const) {
				const row = { name: `${name} product`, orders: 1, units: 1, revenue: 1 };
				const report = { from_month: "2025-01", to_month: "2025-12", currency: "PKR", total: row, by_month: [row], by_product: [row], by_customer: [row] };
				await db.query(
					"INSERT INTO sales_reports (org_id, run_id, created_by, approved_by, published_at, from_month, to_month, status, report) VALUES ($1, $2, $3, $3, now(), '2025-01', '2025-12', 'published', $4)",
					[orgId, `${name}-run`, name, JSON.stringify(report)],
				);
			}
		});
		await withDb(env.OWNER_DATABASE_URL, (db) =>
			db.query(
				`INSERT INTO events (org_id, position, name, happened_once, data, caused_by, published_at)
				 SELECT org_id, 1, 'order.created', 'test', jsonb_build_object('order_no', word || '-1', 'customer', word || ' shop', 'total', 1, 'currency', 'PKR'), 'test', now()
				 FROM (VALUES ($1, 'alpha'), ($2, 'SECRET')) AS company (org_id, word)`,
				[alpha.orgId, beta.orgId],
			),
		);
		const rules = splitPolicy("returns.md", "# Returns\n\n1. Unopened items can be returned within 7 days.");
		const embeddings = await embedDocument(testEmbedder, rules);
		for (const { orgId } of [alpha, beta]) {
			await withDb(env.OWNER_DATABASE_URL, (db) =>
				inTenant(db, orgId, (tx) => saveDocument(tx, orgId, "test", rules, embeddings, testEmbedder.model)),
			);
		}
		for (const { orgId } of [alpha, beta]) await embedProducts(orgId);
		await markAsSecret(beta.orgId);
		tables = await asConnector(async (db) => {
			const { rows } = await db.query(
				`SELECT c.oid::regclass::text AS name, has_table_privilege(c.oid, 'UPDATE') AS writable,
				        c.relrowsecurity AS rls, c.relforcerowsecurity AS forced
				 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
				 WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
				   AND has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, 'SELECT, INSERT, UPDATE, DELETE')
				 ORDER BY 1`,
			);
			return rows;
		});
	}, 60_000);
	afterAll(async () => {
		if (alpha && beta) await removeCompanies([alpha.orgId, beta.orgId]);
	});

	it("every table the server can reach has row-level security, enabled and forced", () => {
		expect(tables.map((t) => t.name)).toEqual([
			"categories", "company_playbook", "company_settings", "customers", "events", "import_failures", "imports", "order_items", "orders",
			"policy_documents", "policy_passages", "products", "sales_reports", "staging.flat_sales", "tenants",
		]);
		expect(tables.filter((t) => !t.rls || !t.forced)).toEqual([]);
	});

	it("reading: only your own rows, and none at all when no company is set", async () => {
		await asConnector(async (db) => {
			for (const { name } of tables) {
				const count = async () =>
					(await db.query<{ mine: number; others: number }>(
						`SELECT count(*) FILTER (WHERE org_id = $1)::int AS mine,
						        count(*) FILTER (WHERE org_id <> $1)::int AS others FROM ${name}`,
						[alpha.orgId],
					)).rows[0]!;
				const asAlpha = await inTenant(db, alpha.orgId, count);
				expect(asAlpha.mine, `${name}: Alpha's own rows`).toBeGreaterThan(0);
				expect(asAlpha.others, `${name}: other companies' rows`).toBe(0);
				// The same connection, after the transaction: the company must not stay behind.
				expect(await count(), `${name}: no company set`).toEqual({ mine: 0, others: 0 });
			}
		});
	});

	it("writing: Alpha can't change, delete, take over or create another company's rows", async () => {
		await asConnector(async (db) => {
			for (const { name } of tables.filter((t) => t.writable)) {
				const run = (sql: string, ...params: string[]) => attempt(db, alpha.orgId, sql, params);
				expect(await run(`UPDATE ${name} SET org_id = org_id WHERE org_id = $1`, beta.orgId), name).toBe("0 rows");
				expect(await run(`DELETE FROM ${name} WHERE org_id = $1`, beta.orgId), name).toMatch(
					// The server may not delete settings, a playbook, an import or a report at all, not even its own.
					["company_settings", "company_playbook", "imports", "sales_reports"].includes(name) ? /permission denied/ : /^0 rows$/,
				);
				// WITH CHECK: handing one of her own rows to Beta is refused as well.
				expect(await run(`UPDATE ${name} SET org_id = $1`, beta.orgId), name).toBe("refused by RLS");
			}
			const insert = "INSERT INTO categories (org_id, name) VALUES ($1, 'Planted')";
			expect(await attempt(db, alpha.orgId, insert, [beta.orgId])).toBe("refused by RLS");
			expect(await attempt(db, alpha.orgId, insert, [alpha.orgId])).toBe("1 rows");
		});
	});

	it("no side door: no SECURITY DEFINER function, owner's view or materialized view", async () => {
		const doors = await asConnector(async (db) => {
			const { rows } = await db.query<{ door: string }>(
				`SELECT 'function ' || p.oid::regprocedure AS door
				 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
				 WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
				   AND has_schema_privilege(n.oid, 'USAGE') AND has_function_privilege(p.oid, 'EXECUTE')
				 UNION ALL
				 SELECT CASE c.relkind WHEN 'm' THEN 'materialized view ' ELSE 'view ' END || c.oid::regclass
				 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
				 WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
				   AND has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, 'SELECT')
				   AND (c.relkind = 'm' OR (c.relkind = 'v' AND NOT coalesce(c.reloptions::text ~* 'security_invoker=(true|on|1)', false)))`,
			);
			return rows.map((row) => row.door);
		});
		expect(doors).toEqual([]);
	});

	it("nobody can TRUNCATE, because row-level security doesn't apply to it", async () => {
		const canTruncate = (db: Client) =>
			db
				.query<{ name: string }>("SELECT t AS name FROM unnest($1::text[]) t WHERE has_table_privilege(t, 'TRUNCATE')", [
					tables.map((t) => t.name),
				])
				.then(({ rows }) => rows);
		expect(await asConnector(canTruncate)).toEqual([]);
		expect(await withDb(env.OWNER_DATABASE_URL, canTruncate)).toEqual([]);
	});

	it("every tool: Alpha's answers have her data and never the word SECRET", async () => {
		const month = { from: "2026-01-01", to: "2026-12-31" };
		// For each tool: the calls to make, and something of Alpha's that must be there.
		const calls: Record<string, { args: Record<string, unknown>[]; mine: string }> = {
			describe_schema: { args: [{}], mine: '"rows_in_your_company":77' },
			answer_business_question: { args: BUSINESS_QUESTIONS.map((question) => ({ question, limit: 20 })), mine: "Ali Traders" },
			compare_designs: { args: COMPARISONS.map((comparison) => ({ comparison })), mine: "Ali Traders" },
			list_orders: { args: [{ limit: 50 }, { ...month, limit: 50 }, { customer: "SECRET" }, { product: "SECRET" }], mine: "SO-1077" },
			get_sales_summary: { args: SUMMARY_GROUPS.map((group_by) => ({ group_by, limit: 50 })), mine: "790555" },
			open_order_form: { args: [{}, { customer: "Ali Traders", items: [{ product: "Black Tea 500g", quantity: 2 }] }], mine: "Ali Traders" },
			create_order: { args: [{ customer: "Bilal Store", items: [{ product: "Basmati Rice 5kg", quantity: 1 }] }], mine: "SO-1078" },
			bulk_import_orders: {
				// No such customer, so the background work adds no order to the totals checked below.
				args: [{ csv: "order_date,customer_email,product,quantity,unit_price\n2025-01-05,nobody@example.com,Black Tea 500g,1,900" }],
				mine: '"rows_queued":1',
			},
			// Beta's import by its ID is "no import with this ID". Without an ID, Alpha's own latest.
			get_import_status: { args: [{ import_id: "SECRET-import" }, { import_id: "alpha-import" }], mine: "You have no import with this ID" },
			start_sales_report: { args: [{ year: 2026 }], mine: '"already_running":false' },
			generate_sales_report: { args: [{ from_month: "2026-01", to_month: "2026-06" }], mine: '"period":"2026-01 to 2026-06"' },
			// Beta's report by its ID is "no report with this ID".
			get_report_status: { args: [{ run_id: "SECRET-run" }, { run_id: "alpha-run" }], mine: "alpha product" },
			approve_report: { args: [{ run_id: "SECRET-run" }, { run_id: "alpha-run" }], mine: "was already published" },
			list_recent_events: { args: [{}, { name: "order.created", hours: 744, limit: 50 }], mine: "alpha shop" },
			add_to_draft: { args: [{ customer: "Bilal Store", items: [{ product: "Black Tea 500g", total_quantity: 2 }] }], mine: "Black Tea 500g" },
			view_draft: { args: [{}], mine: "Black Tea 500g" },
			submit_draft: { args: [{}], mine: "SO-1079" },
			clear_draft: { args: [{}], mine: "nothing to clear" },
			search_sales_policy: { args: [{ question: "Can unopened items be returned?" }, { question: "SECRET returns" }], mine: "within 7 days" },
			find_products: { args: [{ need: "flour for making roti" }, { need: "SECRET flour" }], mine: "Chakki Atta 10kg" },
			add_policy_document: { args: [{ document: "hours.md", text: "# Hours\n1. Alpha is open on Sunday." }], mine: "Alpha is open on Sunday" },
			list_company_members: { args: [{}], mine: "alpha.matrix@example.com" },
			list_my_companies: { args: [{}], mine: "alpha.matrix" },
			get_company_settings: { args: [{}], mine: "AED" },
			update_company_settings: { args: [{ fiscal_year_start_month: 7 }], mine: '"currency":"AED","fiscal_year_start_month":7' },
			update_company_playbook: { args: [{ monthly_sales_target: 300000 }], mine: "Rice is sold in cartons" },
			invite_member: { args: [{ email: "new.matrix@example.com" }], mine: "new.matrix@example.com" },
			// Beta's admin: Alpha's tool must act as if there were no such person.
			remove_member: { args: [{ email: beta.email }], mine: "is not a member of your company" },
		};
		// A new tool must be added here before the suite passes again.
		expect(Object.keys(calls).sort()).toEqual((await toolNames(alpha)).sort());

		// Beta has a draft too, so there is something that could leak.
		await call(beta, "add_to_draft", { customer: "SECRET Bilal Store", items: [{ product: "SECRET Black Tea 500g", total_quantity: 1 }] });
		// These change the totals or need each other's result, so they run last and in this order.
		const inOrder = ["create_order", "add_to_draft", "view_draft", "submit_draft", "clear_draft"];
		await Promise.all(
			Object.entries(calls)
				.filter(([tool]) => !inOrder.includes(tool))
				.map(async ([tool, { args, mine }]) => {
					const replies = [];
					for (const input of args) replies.push(await call(alpha, tool, input));
					// Some tools repeat the caller's own filters for their screen, and one of them is the word SECRET.
					// So check that it repeats exactly what was sent, then look for Beta's data in all the rest.
					replies.forEach((reply, i) => {
						const echo = reply.result?.structuredContent?.filters;
						if (echo === undefined) return;
						const { from = null, to = null, customer = null, product = null } = args[i]!;
						expect(echo, `${tool}: the filters`).toEqual({ from, to, customer, product });
						delete reply.result!.structuredContent!.filters;
					});
					const text = JSON.stringify(replies.map((reply) => reply.result));
					expect(text, `${tool}: Alpha's own data`).toContain(mine);
					expect(text, `${tool}: Beta's data`).not.toContain("SECRET");
					expect(text, `${tool}: Beta's settings`).not.toMatch(/QAR|987654/);
					// remove_member repeats the email it was given, and nothing else.
					if (tool !== "remove_member") expect(text, `${tool}: Beta's people`).not.toContain("beta.matrix");
				}),
		);
		for (const tool of inOrder) {
			const reply = JSON.stringify(await call(alpha, tool, calls[tool]!.args[0]));
			expect(reply, tool).toContain(calls[tool]!.mine);
			expect(reply, tool).not.toContain("SECRET");
		}
	}, 90_000);

	it("'not found' is the same whether a row is missing or belongs to another company", async () => {
		const items = [{ product: "Basmati Rice 5kg", quantity: 1 }];
		const [betas, nobodys] = await Promise.all([
			call(alpha, "create_order", { customer: "SECRET Bilal Store", items }),
			call(alpha, "create_order", { customer: "Missing Store", items }),
		]);
		expect(betas.result?.isError).toBe(true);
		expect(textOf(betas).replace("SECRET Bilal Store", "X")).toBe(textOf(nobodys).replace("Missing Store", "X"));

		const order = (product: string) =>
			call(alpha, "create_order", { customer: "Bilal Store", items: [{ product, quantity: 1 }] });
		const [betasProduct, noProduct] = await Promise.all([order("SECRET Basmati Rice 5kg"), order("Missing Rice")]);
		expect(betasProduct.result?.isError).toBe(true);
		expect(textOf(betasProduct).replace("SECRET Basmati Rice 5kg", "X")).toBe(textOf(noProduct).replace("Missing Rice", "X"));
	});
});
