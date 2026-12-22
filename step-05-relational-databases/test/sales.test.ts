// The three read-only sales tools, called through /mcp as signed-in users, against
// the Neon test branch.
//
// Alice's company gets a copy of the demo data; Bob's company has none. The expected
// answers come from an oracle: the same facts worked out a different way, from the
// 1NF copy of the spreadsheet (staging.sales_1nf), not with the tools' own SQL.
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoData, DEMO_ORG_ID } from "../db/seed-demo.ts";
import { withDb } from "../src/db.ts";
import { BASE, connectTestUser, type TestUser } from "./auth-helpers.ts";

const hasDb = env.DATABASE_URL !== "";
const PROTOCOL_VERSION = "2026-07-28";

interface ToolReply {
	result?: { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown> };
	error?: { message: string };
}

async function call(user: TestUser, name: string, args: Record<string, unknown> = {}): Promise<ToolReply> {
	const response = await exports.default.fetch(
		new Request(`${BASE}/mcp`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${user.token}`,
				host: new URL(BASE).host,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				"mcp-protocol-version": PROTOCOL_VERSION,
				"mcp-method": "tools/call",
				"mcp-name": name,
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name,
					arguments: args,
					_meta: {
						"io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
						"io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
						"io.modelcontextprotocol/clientCapabilities": {},
					},
				},
			}),
		}),
	);
	const body = await response.text();
	return JSON.parse(body.match(/^data: (.+)$/m)?.[1] ?? body) as ToolReply;
}

const rowsOf = (reply: ToolReply) => reply.result?.structuredContent?.rows as Record<string, unknown>[];
const textOf = (reply: ToolReply) => reply.result?.content[0]?.text ?? "";

// The oracle's own query, on the 1NF copy of the spreadsheet.
async function oracle<T>(sql: string): Promise<T[]> {
	return withDb(env.DATABASE_URL, async (db) => (await db.query(sql, [DEMO_ORG_ID])).rows as T[]);
}

async function removeCompanies(orgIds: string[]): Promise<void> {
	await withDb(env.DATABASE_URL, async (db) => {
		for (const table of ["order_items", "orders", "products", "customers", "categories", "staging.flat_sales"]) {
			await db.query(`DELETE FROM ${table} WHERE org_id = ANY($1)`, [orgIds]);
		}
	});
}

let alice: TestUser; // her company has the demo data
let bob: TestUser; // his company has none

describe.skipIf(!hasDb)("sales tools", () => {
	beforeAll(async () => {
		alice = await connectTestUser("alice.sales@example.com");
		bob = await connectTestUser("bob.sales@example.com");
		await withDb(env.DATABASE_URL, (db) => copyDemoData(db, alice.orgId));
	});
	afterAll(async () => {
		if (alice && bob) await removeCompanies([alice.orgId, bob.orgId]);
	});

	it("describe_schema lists the five tables, their keys and Alice's row counts, and no sales rows", async () => {
		const reply = await call(alice, "describe_schema");
		const tables = reply.result?.structuredContent?.tables as {
			name: string;
			rows_in_your_company: number;
			keys_and_rules: string[];
		}[];
		expect(tables.map((t) => t.name)).toEqual(["customers", "categories", "products", "orders", "order_items"]);
		const orders = tables.find((t) => t.name === "orders")!;
		expect(orders.rows_in_your_company).toBe(77);
		expect(orders.keys_and_rules).toContain("PRIMARY KEY (org_id, order_id)");
		expect(orders.keys_and_rules).toContain(
			"FOREIGN KEY (org_id, customer_id) REFERENCES customers(org_id, customer_id)",
		);
		expect(textOf(reply)).not.toContain("Ali Traders");
	});

	it("monthly_revenue adds up to the spreadsheet's total", async () => {
		const rows = rowsOf(await call(alice, "answer_business_question", { question: "monthly_revenue", year: 2026 }));
		expect(rows).toHaveLength(12);
		const total = rows.reduce((sum, row) => sum + Number(row.revenue), 0);
		const [expected] = await oracle<{ total: number }>(
			"SELECT sum(unit_price * quantity)::float8 AS total FROM staging.sales_1nf WHERE org_id = $1",
		);
		expect(total).toBeCloseTo(expected!.total, 2);
	});

	it("top_customers matches the oracle, customer by customer", async () => {
		const rows = rowsOf(await call(alice, "answer_business_question", { question: "top_customers", limit: 3 }));
		// The oracle groups the spreadsheet by email, the customer's identity.
		const expected = await oracle<{ revenue: number }>(
			`SELECT sum(unit_price * quantity)::float8 AS revenue FROM staging.sales_1nf
			 WHERE org_id = $1 GROUP BY customer_email ORDER BY revenue DESC LIMIT 3`,
		);
		expect(rows.map((row) => row.revenue)).toEqual(expected.map((row) => row.revenue));
	});

	it("top_products matches the oracle", async () => {
		const rows = rowsOf(await call(alice, "answer_business_question", { question: "top_products", limit: 1 }));
		const [expected] = await oracle<{ product: string; units: number }>(
			`SELECT product_name AS product, sum(quantity)::int AS units FROM staging.sales_1nf
			 WHERE org_id = $1 GROUP BY product_name ORDER BY sum(unit_price * quantity) DESC LIMIT 1`,
		);
		expect(rows[0]).toMatchObject({ product: expected!.product, units: expected!.units });
	});

	it("revenue_by_city counts Ali Traders under Karachi only", async () => {
		const rows = rowsOf(await call(alice, "answer_business_question", { question: "revenue_by_city" }));
		const [ali] = await oracle<{ revenue: number }>(
			`SELECT sum(unit_price * quantity)::float8 AS revenue FROM staging.sales_1nf
			 WHERE org_id = $1 AND customer_name = 'Ali Traders'`,
		);
		const [karachiFoods] = await oracle<{ revenue: number }>(
			`SELECT sum(unit_price * quantity)::float8 AS revenue FROM staging.sales_1nf
			 WHERE org_id = $1 AND customer_name = 'Karachi Foods'`,
		);
		const karachi = rows.find((row) => row.city === "Karachi");
		expect(karachi?.revenue).toBeCloseTo(ali!.revenue + karachiFoods!.revenue, 2);
		expect(rows.find((row) => row.city === "Lahore")).toBeUndefined();
	});

	it("average_order_value is revenue divided by orders", async () => {
		const [row] = rowsOf(await call(alice, "answer_business_question", { question: "average_order_value" }));
		expect(row).toMatchObject({ orders: 77, revenue: 790555 });
		expect(row!.average_order_value).toBeCloseTo(790555 / 77, 2);
	});

	it("products_never_sold finds Daal Chana, and price_changes finds basmati", async () => {
		const never = rowsOf(await call(alice, "answer_business_question", { question: "products_never_sold" }));
		expect(never).toEqual([{ product: "Daal Chana 1kg", category: "Pulses", list_price: 390 }]);
		const changes = rowsOf(await call(alice, "answer_business_question", { question: "price_changes" }));
		expect(changes).toEqual([
			{ product: "Basmati Rice 5kg", list_price_today: 1550, lowest_sale_price: 1450, highest_sale_price: 1550 },
		]);
	});

	it("repeat_customers leaves out Bilal Store, who ordered once", async () => {
		const rows = rowsOf(await call(alice, "answer_business_question", { question: "repeat_customers" }));
		expect(rows.length).toBeGreaterThan(0);
		expect(rows.every((row) => Number(row.orders) > 1)).toBe(true);
		expect(rows.find((row) => row.customer === "Bilal Store")).toBeUndefined();
	});

	it("a year with no orders gives an empty answer, not an error", async () => {
		const reply = await call(alice, "answer_business_question", { question: "top_customers", year: 2020 });
		expect(reply.result?.isError).toBeFalsy();
		expect(rowsOf(reply)).toEqual([]);
		expect(textOf(reply)).toContain("No sales found in 2020");
	});

	it("refuses a question that isn't on the list, before any SQL runs", async () => {
		const reply = await call(alice, "answer_business_question", { question: "SELECT * FROM customers" });
		const message = reply.error?.message ?? textOf(reply);
		expect(reply.error !== undefined || reply.result?.isError === true).toBe(true);
		expect(message).toContain("monthly_revenue");
	});

	it("compare_designs shows the two cities, the two spellings and the sums that can't be done", async () => {
		const cities = await call(alice, "compare_designs", { comparison: "customer_cities" });
		const cityDiffs = cities.result?.structuredContent?.differences as string[];
		expect(cityDiffs).toHaveLength(1);
		expect(cityDiffs[0]).toContain("Ali Traders");
		expect(cityDiffs[0]).toContain("Karachi, Lahore");

		const categories = await call(alice, "compare_designs", { comparison: "category_names" });
		expect((categories.result?.structuredContent?.differences as string[]).join(" ")).toContain("Oil & Ghee");

		const products = await call(alice, "compare_designs", { comparison: "product_names" });
		expect((products.result?.structuredContent?.differences as string[]).join(" ")).toContain("Daal Chana 1kg");

		const revenue = await call(alice, "compare_designs", { comparison: "total_revenue" });
		const flat = (revenue.result?.structuredContent?.flat_spreadsheet as Record<string, unknown>[])[0];
		const normalized = (revenue.result?.structuredContent?.normalized_tables as Record<string, unknown>[])[0];
		expect(flat?.rows_that_cannot_be_added).toBe(4);
		expect(normalized?.revenue).toBe(790555);
		expect(Number(flat?.revenue_of_rows_that_can)).toBeLessThan(790555);
	});

	it("tenant isolation: Bob's company sees none of Alice's data in any tool", async () => {
		const schema = await call(bob, "describe_schema");
		const tables = schema.result?.structuredContent?.tables as { rows_in_your_company: number }[];
		expect(tables.every((table) => table.rows_in_your_company === 0)).toBe(true);

		for (const question of ["top_customers", "monthly_revenue", "products_never_sold", "price_changes"]) {
			const reply = await call(bob, "answer_business_question", { question });
			expect(rowsOf(reply), question).toEqual([]);
			expect(JSON.stringify(reply)).not.toContain("Ali Traders");
		}
		const [average] = rowsOf(await call(bob, "answer_business_question", { question: "average_order_value" }));
		expect(average).toMatchObject({ orders: 0, revenue: 0 });

		for (const comparison of ["customer_cities", "total_revenue"]) {
			const reply = await call(bob, "compare_designs", { comparison });
			expect(JSON.stringify(reply)).not.toContain("Ali Traders");
			expect(JSON.stringify(reply)).not.toContain("790555");
		}
	});
});
