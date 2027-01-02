// Two companies, one on each tier: Ali's rows are in the shared database, Hina's in a Neon
// database of her own. First the router, then every way one could try to reach the other.
// Everything of Hina's says SECRET. (One file, because the test database for enterprise
// companies takes one company at a time.)
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../../db/seed-demo.ts";
import { forTenant, withDb } from "../../src/db.ts";
import { tenantDatabase } from "../../src/router.ts";
import { loadTenant } from "../../src/tenant.ts";
import consumerSource from "../../src/import-consumer.ts?raw";
import csvSource from "../../src/csv.ts?raw";
import importsSource from "../../src/imports.ts?raw";
import indexSource from "../../src/index.ts?raw";
import ordersSource from "../../src/orders.ts?raw";
import policiesSource from "../../src/policies.ts?raw";
import playbookSource from "../../src/playbook.ts?raw";
import searchSource from "../../src/search.ts?raw";
import membersSource from "../../src/members.ts?raw";
import tasksSource from "../../src/tasks.ts?raw";
import reportsSource from "../../src/reports.ts?raw";
import reportWorkflowSource from "../../src/report-workflow.ts?raw";
import salesSource from "../../src/sales.ts?raw";
import settingsSource from "../../src/settings.ts?raw";
import skillsSource from "../../src/skills.ts?raw";
import userStateSource from "../../src/user-state.ts?raw";
import { tenantKey } from "../../src/tenant.ts";
import { connectTestUser, post, reconnect, type TestUser } from "../auth-helpers.ts";
import { call, embedProducts, markAsSecret, removeCompanies, send, textOf, toolNames } from "../mcp-helpers.ts";

const SHARED = env.OWNER_DATABASE_URL;
const DEDICATED = env.OWNER_ENTERPRISE_DATABASE_URL;

let ali: TestUser;
let hina: TestUser;

// Counted as the owner, who bypasses row-level security: is a row really there or not?
const ordersIn = (database: string, orgId: string) =>
	withDb(database, async (db) =>
		(await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0]!.n,
	);

it("no tool code names a tier or a database", () => {
	for (const source of [indexSource, consumerSource, csvSource, importsSource, ordersSource, reportsSource, reportWorkflowSource, salesSource, settingsSource, membersSource, policiesSource, searchSource, playbookSource, skillsSource, tasksSource, userStateSource]) {
		expect(source).not.toMatch(/\btier\b|HYPERDRIVE|enterprise/i);
	}
});

it("an unknown database is refused, never replaced by the shared one", () => {
	expect(() => tenantDatabase(env, { orgId: "ali", database: "HYPERDRIVE_GHOST" })).toThrow("not connected");
	expect(() => tenantDatabase(env, { orgId: "ali", database: "AUTH_DB" })).toThrow("not connected");
});

describe.skipIf(!SHARED || !DEDICATED)("shared and dedicated databases", () => {
	beforeAll(async () => {
		[ali, hina] = await Promise.all([
			connectTestUser("ali.router@example.com"),
			connectTestUser("hina.router@example.com"),
		]);
		await withDb(SHARED, async (db) => {
			// A dedicated database has one company, so clear one left by a run that stopped half-way.
			await db.query("DELETE FROM tenants WHERE database_binding = 'HYPERDRIVE_ENTERPRISE'");
			await db.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_ENTERPRISE')", [hina.orgId]);
			await copyDemoData(db, ali.orgId);
		});
		await withDb(DEDICATED, (db) => copyDemoData(db, hina.orgId));
		await Promise.all([embedProducts(ali.orgId), embedProducts(hina.orgId, DEDICATED)]);
		await markAsSecret(hina.orgId, DEDICATED);
		// One event in each company's own database.
		for (const [database, { orgId }, customer] of [[SHARED, ali, "Ali Traders"], [DEDICATED, hina, "SECRET Ali Traders"]] as const) {
			await withDb(database, (db) =>
				db.query(
					`INSERT INTO events (org_id, position, name, happened_once, data, caused_by, published_at)
					 VALUES ($1, 1, 'order.created', 'test', jsonb_build_object('order_no', 'SO-1', 'customer', $2::text, 'total', 1, 'currency', 'PKR'), 'test', now())`,
					[orgId, customer],
				),
			);
		}
		// The same question gets each company's own rule. Added through the tool, as an admin would.
		await call(ali, "add_policy_document", { document: "discounts.md", text: "# Discounts\n1. The largest discount is 10%." });
		await call(hina, "add_policy_document", { document: "discounts.md", text: "# Discounts\n\n1. SECRET: the largest discount is 5%." });
		await call(ali, "update_company_settings", { currency: "AED" });
		await call(hina, "update_company_settings", { currency: "QAR", sales_threshold: 987654 });
		await call(ali, "add_to_draft", { customer: "Ali Traders", items: [{ product: "Basmati Rice 5kg", total_quantity: 1 }] });
		await call(hina, "add_to_draft", { customer: "SECRET Ali Traders", items: [{ product: "SECRET Basmati Rice 5kg", total_quantity: 1 }] });
		await call(ali, "update_company_playbook", { monthly_sales_target: 500000, product_terms: ["Ali sells rice in cartons"] });
		await call(hina, "update_company_playbook", { monthly_sales_target: 987654, sign_off_steps: ["SECRET: Hina signs every order"] });
	});
	afterAll(async () => {
		if (!ali || !hina) return;
		await Promise.all([SHARED, DEDICATED].map((database) => removeCompanies([ali.orgId, hina.orgId], database)));
	});

	it("puts each company on its own tier; one that isn't on the list is shared", async () => {
		expect(await loadTenant(env, ali)).toMatchObject({ tenant: { tier: "shared", database: "HYPERDRIVE" } });
		expect(await loadTenant(env, hina)).toMatchObject({ tenant: { tier: "enterprise", database: "HYPERDRIVE_ENTERPRISE" } });
	});

	it("the same tool answers each company from its own database", async () => {
		const [alis, hinas] = await Promise.all([
			call(ali, "list_orders", { limit: 5 }),
			call(hina, "list_orders", { limit: 5 }),
		]);
		expect(textOf(alis)).toContain("SO-1077");
		expect(textOf(alis)).not.toContain("SECRET");
		expect(textOf(hinas)).toContain("SECRET-SO-1077");
		// The rows really are apart: neither company has a single order in the other's database.
		expect(await ordersIn(SHARED, hina.orgId)).toBe(0);
		expect(await ordersIn(DEDICATED, ali.orgId)).toBe(0);
	});

	it("a new order is saved in the company's own database only", async () => {
		const [shared, dedicated] = [await ordersIn(SHARED, hina.orgId), await ordersIn(DEDICATED, hina.orgId)];
		const reply = await call(hina, "create_order", {
			customer: "SECRET Bilal Store",
			items: [{ product: "SECRET Basmati Rice 5kg", quantity: 1 }],
		});
		expect(reply.result?.isError, textOf(reply)).toBeFalsy();
		expect(await ordersIn(SHARED, hina.orgId)).toBe(shared);
		expect(await ordersIn(DEDICATED, hina.orgId)).toBe(dedicated + 1);
	});

	it("even sent to the wrong database, a company sees no rows there", async () => {
		const seen = (binding: "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE", orgId: string) =>
			forTenant({ connectionString: env[binding].connectionString, orgId }, async (db) =>
				(await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders")).rows[0]!.n,
			);
		expect(await seen("HYPERDRIVE_ENTERPRISE", ali.orgId)).toBe(0);
		expect(await seen("HYPERDRIVE", hina.orgId)).toBe(0);
		expect(await seen("HYPERDRIVE_ENTERPRISE", hina.orgId)).toBeGreaterThan(0); // the check itself works
	});

	it("a company can't see another company's line in the tenants list", async () => {
		const lines = await forTenant({ connectionString: env.HYPERDRIVE.connectionString, orgId: ali.orgId }, async (db) =>
			(await db.query("SELECT org_id FROM tenants")).rows,
		);
		expect(lines).toEqual([]);
	});

	it("a dedicated database takes one company, and a tier must match its database", async () => {
		const add = (tier: string, binding: string) =>
			withDb(SHARED, (db) =>
				db.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ('test-tier', $1, $2)", [tier, binding]),
			);
		await expect(add("enterprise", "HYPERDRIVE_ENTERPRISE")).rejects.toThrow("tenants_one_company_per_database");
		await expect(add("enterprise", "HYPERDRIVE")).rejects.toThrow("check constraint");
		await expect(add("shared", "HYPERDRIVE_OTHER")).rejects.toThrow("check constraint");
	});

	it("both databases have exactly the same migrations", async () => {
		const migrations = (database: string) =>
			withDb(database, async (db) => (await db.query("SELECT name, checksum FROM schema_migrations ORDER BY name")).rows);
		const [shared, dedicated] = await Promise.all([migrations(SHARED), migrations(DEDICATED)]);
		expect(shared.length).toBeGreaterThanOrEqual(9);
		expect(dedicated).toEqual(shared);
	});

	// ------------------------------------------- one company trying to reach the other

	// Acting as `me`, looking for anything of `other`: the words only the other company has.
	const pairs = () =>
		[
			{ me: ali, other: hina, mine: "Ali Traders", theirs: /SECRET|QAR|987654|hina\.router/ },
			{ me: hina, other: ali, mine: "SECRET Ali Traders", theirs: /AED|ali\.router|(?<!SECRET )(Ali Traders|Bilal Store)/ },
		] as const;

	it("an import's background work saves into the company's own database, and never into the other", async () => {
		const csv = "order_date,customer_email,product,quantity,unit_price\n2024-03-05,secret.zain@zaindist.pk,SECRET Black Tea 500g,1,500";
		const counts = () => Promise.all([ordersIn(SHARED, hina.orgId), ordersIn(DEDICATED, hina.orgId), ordersIn(SHARED, ali.orgId)]);
		const before = await counts();
		// Ali sends Hina's rows: to his company these are an unknown customer and product.
		for (const user of [hina, ali]) expect((await call(user, "bulk_import_orders", { csv })).result?.isError).toBeFalsy();
		const finished = async (user: TestUser) => {
			for (let i = 0; i < 20; i++) {
				const { result } = await call(user, "get_import_status");
				if (result?.structuredContent?.finished) return result.structuredContent;
				await new Promise((resolve) => setTimeout(resolve, 2000));
			}
			throw new Error("the import did not finish");
		};
		expect(await finished(hina)).toMatchObject({ rows_saved: 1, rows_failed: 0 });
		expect(await finished(ali)).toMatchObject({ rows_saved: 0, rows_failed: 1 });
		expect(await counts()).toEqual([before[0], before[1]! + 1, before[2]]);
	});

	it("a report's background work reads and saves in the company's own database", async () => {
		const reports = (database: string, orgId: string) =>
			withDb(database, async (db) => (await db.query("SELECT status, report->'total'->>'revenue' AS revenue FROM sales_reports WHERE org_id = $1", [orgId])).rows);
		const both = await Promise.all([ali, hina].map(async (user) => {
			const { run_id } = (await call(user, "start_sales_report", { year: 2026 })).result!.structuredContent as { run_id: string };
			for (let i = 0; i < 30; i++) {
				const status = (await call(user, "get_report_status", { run_id })).result?.structuredContent;
				if (status?.status === "waiting_for_approval") return { run_id, status: status.status, summary: status.summary };
				if (status?.finished) throw new Error(`the report is ${status.status}: ${status.stopped_reason}`);
				await new Promise((resolve) => setTimeout(resolve, 2000));
			}
			throw new Error("the report did not finish");
		}));
		expect(both.map((status) => status.status)).toEqual(["waiting_for_approval", "waiting_for_approval"]);
		// Ali is an admin, but not in Hina's company: for him her run doesn't exist.
		const crossed = await call(ali, "approve_report", { run_id: both[1].run_id });
		expect(textOf(crossed)).toBe(textOf(await call(ali, "approve_report", { run_id: "no-such-run" })));
		expect(crossed.result?.isError).toBe(true);
		expect(JSON.stringify(both[0])).not.toContain("SECRET");
		expect(both[1]).toMatchObject({ summary: { currency: "QAR", top_customers: expect.arrayContaining([expect.objectContaining({ name: expect.stringContaining("SECRET") })]) } });
		const [alis, hinas] = await Promise.all([reports(SHARED, ali.orgId), reports(DEDICATED, hina.orgId)]);
		expect([alis.length, hinas.length]).toEqual([1, 1]);
		expect(alis[0].revenue).not.toBe(hinas[0].revenue);
		expect([await reports(DEDICATED, ali.orgId), await reports(SHARED, hina.orgId)]).toEqual([[], []]);
		expect(hinas[0].status).toBe("waiting_for_approval");
	});

	it("every read tool, both ways: only the caller's own company answers", async () => {
		const reads: Record<string, Record<string, unknown>> = {
			describe_schema: {},
			answer_business_question: { question: "top_customers", limit: 20 },
			compare_designs: { comparison: "product_names" },
			list_orders: { limit: 50 },
			get_sales_summary: { group_by: "customer", limit: 50 },
			open_order_form: {},
			list_company_members: {},
			list_my_companies: {},
			get_company_settings: {},
			view_draft: {},
			get_import_status: {},
			get_report_status: {},
			list_recent_events: {},
			// The other company has a rule that fits this question far better.
			search_sales_policy: { question: "What is the largest discount?" },
			find_products: { need: "flour for making roti" },
		};
		const writes = ["create_order", "bulk_import_orders", "generate_sales_report", "start_sales_report", "approve_report", "add_to_draft", "clear_draft", "submit_draft", "update_company_settings", "update_company_playbook", "invite_member", "remove_member", "add_policy_document"];
		// A new tool must be added here before the suite passes again.
		expect([...Object.keys(reads), ...writes].sort()).toEqual((await toolNames(ali)).sort());

		for (const { me, mine, theirs } of pairs()) {
			const replies = await Promise.all(Object.entries(reads).map(async ([tool, args]) => [tool, await call(me, tool, args)] as const));
			for (const [tool, reply] of replies) {
				expect(reply.result?.isError, `${tool}: ${textOf(reply)}`).toBeFalsy();
				expect(JSON.stringify(reply), `${tool} as ${me.email}`).not.toMatch(theirs);
			}
			// Not an empty list: a tool that shows nobody anything would pass the check above.
			expect(JSON.stringify(Object.fromEntries(replies).list_recent_events)).toContain("order.created");
			// The check itself works: each one does see their own customers.
			expect(JSON.stringify(replies)).toContain(mine);
		}
	});

	it("the same policy question gets each company its own rule, with its own line", async () => {
		const ask = async (user: TestUser) =>
			(await call(user, "search_sales_policy", { question: "What is the largest discount?" })).result?.structuredContent;
		expect(await ask(ali)).toMatchObject({ abstained: false, passages: [{ document: "discounts.md", line: 2, text: "The largest discount is 10%." }] });
		expect(await ask(hina)).toMatchObject({ abstained: false, passages: [{ document: "discounts.md", line: 3, text: "SECRET: the largest discount is 5%." }] });
	});

	it("guessed names and order numbers of the other company find nothing", async () => {
		const [byCustomer, byProduct, order, remove] = await Promise.all([
			call(ali, "list_orders", { customer: "SECRET" }),
			call(ali, "list_orders", { product: "SECRET" }),
			call(ali, "create_order", { customer: "SECRET Bilal Store", items: [{ product: "Basmati Rice 5kg", quantity: 1 }] }),
			call(ali, "remove_member", { email: hina.email }),
		]);
		expect(textOf(byCustomer)).toContain("No orders match");
		expect(textOf(byProduct)).toContain("No orders match");
		expect(order.result?.isError).toBe(true);
		expect(remove.result?.isError).toBe(true);
		expect((await call(hina, "list_my_companies")).result?.isError).toBeFalsy(); // still in her company
	});

	it("a page cursor copied from the other company shows only the caller's own orders", async () => {
		const hinas = await call(hina, "list_orders", { limit: 5 });
		const cursor = hinas.result?.structuredContent?.next_cursor;
		expect(cursor).toBeTruthy();
		const page = await call(ali, "list_orders", { limit: 5, cursor });
		expect(page.result?.isError, textOf(page)).toBeFalsy();
		expect(JSON.stringify(page)).not.toContain("SECRET");
	});

	it("a query that forgot its WHERE clause still sees one company, in both databases", async () => {
		for (const { me } of pairs()) {
			const result = await loadTenant(env, me);
			if (!result.ok) throw new Error("expected a tenant");
			const orgs = await forTenant(tenantDatabase(env, result.tenant), async (db) => {
				const found = new Set<string>();
				for (const table of ["orders", "order_items", "customers", "products", "categories", "staging.flat_sales", "company_settings", "company_playbook", "policy_documents", "policy_passages", "imports", "import_failures", "sales_reports"]) {
					for (const { org_id } of (await db.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${table}`)).rows) found.add(org_id);
				}
				return [...found];
			});
			// The dedicated database also has the demo company's rows, so this proves something there too.
			expect(orgs).toEqual([me.orgId]);
		}
	});

	it("the only resources are the screens, the same files for every company, and there are no prompts", async () => {
		// A resource that depends on the company must come with its own isolation test here.
		const files = async (user: TestUser) => {
			const list = (await send(user, "resources/list", {})) as { result: { resources: { uri: string }[] } };
			return Promise.all(
				list.result.resources.map(async ({ uri }) => {
					const reply = (await send(user, "resources/read", { uri, name: uri })) as { result: { contents: { text: string }[] } };
					return { uri, text: reply.result.contents[0]!.text };
				}),
			);
		};
		const [alis, hinas] = await Promise.all([files(ali), files(hina)]);
		expect(alis.length).toBeGreaterThan(0);
		expect(alis.every(({ uri }) => uri.startsWith("ui://stockroom/"))).toBe(true);
		expect(hinas).toEqual(alis);

		for (const [method, params] of [
			["resources/read", { uri: `stockroom://${hina.orgId}/orders` }],
			["prompts/list", {}],
			["prompts/get", { name: "orders" }],
		] as const) {
			const reply = (await send(ali, method, params)) as { error?: unknown; result?: unknown };
			expect(reply.error, `${method}: ${JSON.stringify(reply)}`).toBeTruthy();
		}
	});

	it("each company's playbook skill is its own, whichever way it is asked for", async () => {
		const uri = "skill://company-playbook/SKILL.md";
		for (const { me, mine, theirs } of [
			{ me: ali, mine: ["500000 AED", "Ali sells rice in cartons"], theirs: /SECRET|QAR|987654|Hina/ },
			{ me: hina, mine: ["987654 QAR", "SECRET: Hina signs every order"], theirs: /AED|500000|Ali sells/ },
		]) {
			const [list, get, read] = (await Promise.all([
				send(me, "skills/list", {}),
				send(me, "skills/get", { uri, name: uri }),
				send(me, "resources/read", { uri, name: uri }),
			])) as [{ result: { skills: { uri: string }[] } }, { result: { skill: object } }, { result: { contents: { text: string }[] } }];
			for (const answer of [list, get, read]) {
				expect(JSON.stringify(answer)).not.toMatch(theirs);
				expect(answer.result).toMatchObject({ cacheScope: "private" });
			}
			for (const words of mine) expect(read.result.contents[0]!.text).toContain(words);
			expect(list.result.skills).toContainEqual(get.result.skill);
		}
		// No address reaches the other company's: not with its ID in front, and not as a query.
		for (const guess of [`skill://${hina.orgId}/company-playbook/SKILL.md`, `${uri}?org=${hina.orgId}`, `skill://company-playbook/${hina.orgId}/SKILL.md`]) {
			for (const method of ["skills/get", "resources/read"]) {
				const reply = (await send(ali, method, { uri: guess, name: guess })) as { error?: unknown };
				expect(reply.error, `${method} ${guess}: ${JSON.stringify(reply)}`).toBeTruthy();
			}
		}
	});

	it("settings copies are kept under the company's own key", async () => {
		await Promise.all([call(ali, "get_company_settings"), call(hina, "get_company_settings")]);
		const [alis, hinas] = await Promise.all([ali, hina].map((user) => env.SETTINGS.get(tenantKey(user, "settings"))));
		expect(alis).toContain("AED");
		expect(hinas).toContain("QAR");
		for (const { name } of (await env.SETTINGS.list()).keys) expect(name).toMatch(/^org:[^:]+:settings$/);
	});

	it("nobody can choose a company they don't belong to", async () => {
		const chosen = await post("/organization/set-active", ali.cookie, { organizationId: hina.orgId });
		expect(chosen.status).toBe(403);
		// And asking again gives a token for his own company.
		expect((await reconnect(ali.email)).orgId).toBe(ali.orgId);
	});

	it("a person in both companies works in the one they picked, until they are removed", async () => {
		const sara = await connectTestUser("sara.router@example.com");
		await env.AUTH_DB.prepare("UPDATE user SET emailVerified = 1 WHERE id = ?1").bind(sara.userId).run();
		for (const admin of [ali, hina]) {
			expect((await call(admin, "invite_member", { email: sara.email })).result?.isError).toBeFalsy();
		}
		const { results } = await env.AUTH_DB.prepare("SELECT id FROM invitation WHERE email = ?1").bind(sara.email).all<{ id: string }>();
		for (const { id } of results) {
			expect((await post("/organization/accept-invitation", sara.cookie, { invitationId: id })).status).toBe(200);
		}

		const inAlis = await reconnect(sara.email, ali.orgId);
		const inHinas = await reconnect(sara.email, hina.orgId);
		expect([inAlis.orgId, inHinas.orgId]).toEqual([ali.orgId, hina.orgId]);
		const [a, h] = await Promise.all([call(inAlis, "list_orders", { limit: 5 }), call(inHinas, "list_orders", { limit: 5 })]);
		expect(textOf(a)).toContain("SO-10");
		expect(textOf(a)).not.toContain("SECRET");
		expect(textOf(h)).toContain("SECRET-SO-10");

		// Removed from Hina's company: that token stops at once, the other keeps working.
		expect((await call(hina, "remove_member", { email: sara.email })).result?.isError).toBeFalsy();
		expect((await call(inHinas, "list_orders")).error?.message).toContain("no longer a member");
		expect((await call(inAlis, "list_orders", { limit: 5 })).result?.isError).toBeFalsy();
		await expect(reconnect(sara.email, hina.orgId)).rejects.toThrow("403");
	});
});
