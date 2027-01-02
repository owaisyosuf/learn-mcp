// THE QUERY CHECK: does every query name the company by itself?
//
// Row-level security hides a forgotten WHERE org_id = $1: the answer is still right, so
// the data matrix passes. But then only one guard is left, and nobody knows. So here
// the same functions run as the owner, who bypasses row-level security. With that guard
// out of the way, a query that forgot the company shows everyone's rows, and fails.
//
// Test database only. The server itself never has the owner's connection string.
import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../db/seed-demo.ts";
import { withDb } from "../src/db.ts";
import { createOrder, listOrders, orderFormData, salesSummary } from "../src/orders.ts";
import { SUMMARY_GROUPS } from "../src/widget-data.ts";
import { embed, testEmbedder } from "../src/embeddings.ts";
import { embedDocument, productsToEmbed, saveDocument, splitPolicy } from "../src/policies.ts";
import { searchPolicies, searchProducts } from "../src/search.ts";
import { answerQuestion, BUSINESS_QUESTIONS, compareDesigns, COMPARISONS, describeSchema } from "../src/sales.ts";
import { embedProducts, markAsSecret, removeCompanies } from "./mcp-helpers.ts";

const hasDb = env.OWNER_DATABASE_URL !== "";
const asOwner = <T>(work: (db: Client) => Promise<T>) => withDb(env.OWNER_DATABASE_URL, work);

// Not "test-seed-...": db.test.ts tidies up everything with that prefix, maybe while this file runs.
const FULL = `test-check-full-${crypto.randomUUID()}`; // has the demo data, marked SECRET
const EMPTY = `test-check-empty-${crypto.randomUUID()}`; // has nothing
const SMALL = `test-check-small-${crypto.randomUUID()}`; // one customer, one product, no orders
const NO_FILTER = { from: null, to: null, customer: null, product: null };

describe.skipIf(!hasDb)("query check: every query filters by company without help", () => {
	beforeAll(async () => {
		await asOwner(async (db) => {
			await copyDemoData(db, FULL);
			await db.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Rice & Atta')", [SMALL]);
			await db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Bilal Store', 'small@example.com', 'Multan')", [SMALL]);
			await db.query(
				`INSERT INTO products (org_id, name, category_id, list_price)
				 SELECT org_id, 'Basmati Rice 5kg', category_id, 99 FROM categories WHERE org_id = $1`,
				[SMALL],
			);
		});
		await embedProducts(FULL);
		const policy = splitPolicy("roti.md", "# Flour\n1. Flour for making roti is never discounted.");
		const vectors = await embedDocument(testEmbedder, policy);
		await asOwner((db) => saveDocument(db, FULL, "test", policy, vectors, testEmbedder.model));
		await markAsSecret(FULL);
	}, 60_000);
	afterAll(() => removeCompanies([FULL, EMPTY, SMALL]));

	it("the owner really does bypass row-level security, or this check proves nothing", async () => {
		const seen = await asOwner(async (db) => {
			const { rows } = await db.query<{ n: number }>("SELECT count(DISTINCT org_id)::int AS n FROM orders");
			return rows[0]!.n;
		});
		expect(seen).toBeGreaterThan(1);
	});

	it("answer_business_question", async () => {
		await asOwner(async (db) => {
			for (const question of BUSINESS_QUESTIONS) {
				const rows = await answerQuestion(db, EMPTY, question, null, 20);
				expect(question === "average_order_value" ? rows[0]?.orders : rows.length, question).toBe(0);
			}
		});
	});

	it("compare_designs and describe_schema", async () => {
		await asOwner(async (db) => {
			for (const comparison of COMPARISONS) {
				const text = JSON.stringify(await compareDesigns(db, EMPTY, comparison));
				expect(text, comparison).not.toMatch(/SECRET|Ali Traders|Basmati|Rice|[1-9]\d{2,}/);
			}
			const tables = await describeSchema(db, EMPTY);
			expect(tables.map((t) => t.rows_in_your_company)).toEqual([0, 0, 0, 0, 0]);
		});
	});

	it("list_orders and get_sales_summary, with and without a product filter", async () => {
		await asOwner(async (db) => {
			for (const filters of [NO_FILTER, { ...NO_FILTER, product: "rice" }]) {
				expect(await listOrders(db, EMPTY, filters, null, 50)).toEqual({ orders: [], next_cursor: null });
				for (const group of SUMMARY_GROUPS) {
					expect(await salesSummary(db, EMPTY, group, filters, 50), group).toEqual({
						rows: [], total: { orders: 0, units: 0, revenue: 0 }, groups_not_shown: 0,
					});
				}
			}
			expect(await orderFormData(db, EMPTY, { customer: "Bilal Store", items: [{ product: "Basmati Rice 5kg", quantity: 1 }] })).toEqual({
				customers: [], products: [], more_customers: false, more_products: false,
				prefill: { customer: null, items: [], not_found: ["Bilal Store", "Basmati Rice 5kg"] },
			});
		});
	});

	it("search_sales_policy and find_products", async () => {
		await asOwner(async (db) => {
			// FULL's rows fit this question perfectly, and must still not be found.
			const [vector] = await embed(testEmbedder, ["flour for making roti"]);
			for (const search of [searchPolicies, searchProducts]) {
				expect((await search(db, FULL, vector!, testEmbedder)).matches, search.name).not.toEqual([]);
				expect(await search(db, EMPTY, vector!, testEmbedder), search.name).toEqual({ searched: false, matches: [] });
			}
		});
	});

	it("saving a policy or product embeddings leaves other companies' rows alone", async () => {
		await asOwner(async (db) => {
			const count = async () =>
				(await db.query("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1", [FULL])).rows[0].n;
			const before = await count();
			const policy = splitPolicy("roti.md", "1. Something else.");
			await saveDocument(db, SMALL, "test", policy, await embedDocument(testEmbedder, policy), testEmbedder.model);
			expect(await count()).toBe(before);
			// SMALL's product has no description, so there is nothing to embed.
			expect(await productsToEmbed(db, SMALL, "another-model")).toEqual([]);
		});
	});

	it("create_order: finds, numbers and prices from its own company only", async () => {
		const order = { customer: "Bilal Store", items: [{ product: "Basmati Rice 5kg", quantity: 2 }] };
		await asOwner(async (db) => {
			const attempt = (orgId: string, input = order) => createOrder(db, orgId, "test-user", input);
			// Other companies have a Bilal Store and this rice, and orders far above SO-1001.
			expect(await attempt(SMALL)).toMatchObject({
				order_no: "SO-1001", customer: "Bilal Store", total: 198,
				items: [{ product: "Basmati Rice 5kg", quantity: 2, unit_price: 99 }],
			});
			// The suggestions in the error messages come from the same company too.
			await expect(attempt(EMPTY)).rejects.toThrow("(none yet)");
			await expect(attempt(SMALL, { ...order, customer: "Nobody" })).rejects.toThrow("existing customer: Bilal Store.");
			await expect(attempt(SMALL, { ...order, items: [{ product: "Nothing", quantity: 1 }] })).rejects.toThrow(
				"existing product: Basmati Rice 5kg.",
			);
		});
	});
});
