// list_orders, get_sales_summary and create_order, called through /mcp as signed-in
// users against the Neon test branch. Reading is checked against an oracle: the same
// facts worked out from the 1NF copy of the spreadsheet (staging.sales_1nf).
import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoData, DEMO_ORG_ID } from "../db/seed-demo.ts";
import { forTenant, withDb } from "../src/db.ts";
import { createOrder, decodeCursor, encodeCursor, type OrderSummary } from "../src/orders.ts";
import { connectTestUser, type TestUser } from "./auth-helpers.ts";
import { call, removeCompanies, rowsOf, textOf, type ToolReply } from "./mcp-helpers.ts";

const hasDb = env.OWNER_DATABASE_URL !== "";

// Reads the database directly, as the owner, to check what a tool really did.
async function check<T>(sql: string, params: unknown[]): Promise<T[]> {
	return withDb(env.OWNER_DATABASE_URL, async (db) => (await db.query(sql, params)).rows as T[]);
}

const pageOf = (reply: ToolReply) =>
	reply.result?.structuredContent as { orders: OrderSummary[]; next_cursor: string | null };

it("a cursor survives the round trip, and anything we didn't make is refused", () => {
	expect(decodeCursor(encodeCursor({ date: "2026-08-14", id: "42" }))).toEqual({ date: "2026-08-14", id: "42" });
	for (const bad of ["", "%%%", btoa("hello"), btoa("2026-99-99|1"), btoa("2026-08-14|1; DROP TABLE orders")]) {
		expect(decodeCursor(bad), bad).toBeUndefined();
	}
});

describe.skipIf(!hasDb)("reading orders", () => {
	let alice: TestUser; // her company has the demo data
	let bob: TestUser; // his company has none

	beforeAll(async () => {
		[alice, bob] = await Promise.all([
			connectTestUser("alice.reads@example.com"),
			connectTestUser("bob.reads@example.com"),
		]);
		await withDb(env.OWNER_DATABASE_URL, (db) => copyDemoData(db, alice.orgId));
	});
	afterAll(async () => {
		if (alice && bob) await removeCompanies([alice.orgId, bob.orgId]);
	});

	it("list_orders pages through every order once, newest first, and the totals add up", async () => {
		const seen: OrderSummary[] = [];
		let cursor: string | null = null;
		let pages = 0;
		do {
			const page = pageOf(await call(alice, "list_orders", { limit: 30, ...(cursor && { cursor }) }));
			seen.push(...page.orders);
			cursor = page.next_cursor;
			pages += 1;
		} while (cursor && pages < 10);

		expect(pages).toBe(3); // 30 + 30 + 17
		expect(new Set(seen.map((o) => o.order_no)).size).toBe(77);
		const dates = seen.map((o) => o.order_date);
		expect(dates).toEqual([...dates].sort().reverse());
		expect(seen.reduce((sum, o) => sum + o.total, 0)).toBe(790555);
	});

	it("list_orders filters by date, customer and product, and matches the oracle", async () => {
		const august = pageOf(await call(alice, "list_orders", { from: "2026-08-01", to: "2026-08-31", limit: 50 }));
		const expected = await check<{ order_no: string }>(
			`SELECT DISTINCT order_no FROM staging.sales_1nf
			 WHERE org_id = $1 AND order_date BETWEEN '2026-08-01' AND '2026-08-31' ORDER BY 1`,
			[DEMO_ORG_ID],
		);
		expect(august.orders.map((o) => o.order_no).sort()).toEqual(expected.map((o) => o.order_no));

		const both = pageOf(await call(alice, "list_orders", { customer: "ali tra", product: "basmati", limit: 50 }));
		const expectedBoth = await check<{ order_no: string }>(
			`SELECT DISTINCT order_no FROM staging.sales_1nf
			 WHERE org_id = $1 AND customer_name = 'Ali Traders' AND product_name LIKE 'Basmati%' ORDER BY 1`,
			[DEMO_ORG_ID],
		);
		expect(expectedBoth.length).toBeGreaterThan(0);
		expect(both.orders.map((o) => o.order_no).sort()).toEqual(expectedBoth.map((o) => o.order_no));
	});

	it("a % in a filter is plain text, not a wildcard", async () => {
		expect(pageOf(await call(alice, "list_orders", { customer: "%" })).orders).toEqual([]);
	});

	it("a bad cursor and a backwards date range get an error that says how to fix it", async () => {
		const cursor = await call(alice, "list_orders", { cursor: "made-up" });
		expect(cursor.result?.isError).toBe(true);
		expect(textOf(cursor)).toContain("next_cursor");
		const range = await call(alice, "get_sales_summary", { group_by: "month", from: "2026-09-01", to: "2026-08-01" });
		expect(range.result?.isError).toBe(true);
		expect(textOf(range)).toContain("backwards");
	});

	it("get_sales_summary matches the oracle for each grouping", async () => {
		const column = { month: "to_char(order_date, 'YYYY-MM')", product: "product_name", customer: "customer_email" };
		for (const group_by of ["month", "product", "customer"] as const) {
			const reply = await call(alice, "get_sales_summary", { group_by, limit: 50 });
			const expected = await check<{ revenue: number }>(
				`SELECT sum(unit_price * quantity)::float8 AS revenue FROM staging.sales_1nf
				 WHERE org_id = $1 GROUP BY ${column[group_by]}`,
				[DEMO_ORG_ID],
			);
			const sorted = (list: unknown[]) => list.map(Number).sort((a, b) => a - b);
			expect(sorted(rowsOf(reply).map((r) => r.revenue)), group_by).toEqual(sorted(expected.map((r) => r.revenue)));
			// The overall total counts each order once, whatever the grouping.
			expect(reply.result?.structuredContent?.total).toMatchObject({ orders: 77, revenue: 790555 });
		}
	});

	it("get_sales_summary says how many groups it left out, and still totals all of them", async () => {
		const content = (await call(alice, "get_sales_summary", { group_by: "customer", limit: 3 })).result?.structuredContent;
		expect(content?.rows).toHaveLength(3);
		expect(content?.groups_not_shown).toBe(7);
		expect(content?.total).toMatchObject({ orders: 77, revenue: 790555 });
	});

	it("tenant isolation: Bob sees no orders, no totals, and Alice's cursor gives him nothing", async () => {
		const cursor = pageOf(await call(alice, "list_orders", { limit: 1 })).next_cursor;
		expect(cursor).not.toBeNull();
		expect(pageOf(await call(bob, "list_orders", { cursor })).orders).toEqual([]);
		expect(pageOf(await call(bob, "list_orders")).orders).toEqual([]);
		const summary = await call(bob, "get_sales_summary", { group_by: "customer" });
		expect(summary.result?.structuredContent).toMatchObject({ rows: [], total: { orders: 0, units: 0, revenue: 0 } });
	});
});

describe.skipIf(!hasDb)("create_order", () => {
	let carol: TestUser; // her company has the demo data
	let dave: TestUser; // his company has none

	beforeAll(async () => {
		[carol, dave] = await Promise.all([
			connectTestUser("carol.writes@example.com"),
			connectTestUser("dave.writes@example.com"),
		]);
		await withDb(env.OWNER_DATABASE_URL, (db) => copyDemoData(db, carol.orgId));
	});
	afterAll(async () => {
		if (carol && dave) await removeCompanies([carol.orgId, dave.orgId]);
	});

	const orderCount = async (user: TestUser) =>
		(await check<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [user.orgId]))[0]!.n;

	it("saves the order and its items at today's catalog price, under the signed-in user", async () => {
		const reply = await call(carol, "create_order", {
			customer: "bilal store",
			// The price the model tries to send is ignored.
			items: [{ product: "Basmati Rice 5kg", quantity: 2, unit_price: 1 }, { product: "Daal Chana 1kg", quantity: 3 }],
		});
		expect(textOf(reply)).toContain("Saved order SO-1078 for Bilal Store");
		expect(reply.result?.structuredContent).toMatchObject({
			order_no: "SO-1078",
			items: [
				{ product: "Basmati Rice 5kg", quantity: 2, unit_price: 1550, line_total: 3100 },
				{ product: "Daal Chana 1kg", quantity: 3, unit_price: 390, line_total: 1170 },
			],
			total: 4270,
		});
		const [row] = await check<{ created_by: string; lines: number }>(
			`SELECT o.created_by, count(*)::int AS lines FROM orders o JOIN order_items i USING (org_id, order_id)
			 WHERE o.org_id = $1 AND o.order_no = 'SO-1078' GROUP BY 1`,
			[carol.orgId],
		);
		expect(row).toEqual({ created_by: carol.userId, lines: 2 });
	});

	it("an unknown customer or product, or a product listed twice, saves nothing and says how to fix it", async () => {
		const before = await orderCount(carol);
		const good = { product: "Basmati Rice 5kg", quantity: 1 };
		const customer = await call(carol, "create_order", { customer: "Nobody Store", items: [good] });
		expect(textOf(customer)).toContain("Bilal Store"); // suggests real customers
		const product = await call(carol, "create_order", { customer: "Bilal Store", items: [good, { product: "Rice", quantity: 1 }] });
		expect(textOf(product)).toContain("Basmati Rice 5kg"); // suggests real products
		const twice = await call(carol, "create_order", { customer: "Bilal Store", items: [good, { product: "basmati rice 5KG", quantity: 1 }] });
		expect(textOf(twice)).toContain("listed twice");
		for (const reply of [customer, product, twice]) {
			expect(reply.result?.isError).toBe(true);
			expect(textOf(reply)).toContain("Nothing was saved");
		}
		expect(await orderCount(carol)).toBe(before);
	});

	it("the schema refuses a zero, negative or broken quantity and an empty order, before any SQL runs", async () => {
		const item = (quantity: number) => ({ customer: "Bilal Store", items: [{ product: "Basmati Rice 5kg", quantity }] });
		for (const args of [item(0), item(-2), item(1.5), { customer: "Bilal Store", items: [] }]) {
			const reply = await call(carol, "create_order", args);
			expect(reply.error !== undefined || reply.result?.isError === true).toBe(true);
		}
	});

	it("transaction: if the items fail after the order row is written, the order is undone too", async () => {
		const before = await orderCount(carol);
		const attempt = forTenant({ connectionString: env.HYPERDRIVE.connectionString, orgId: carol.orgId }, (db) => {
			// The same connection, except that writing the items breaks.
			const broken = {
				query: (sql: string, params?: unknown[]) =>
					sql.includes("INSERT INTO order_items") ? Promise.reject(new Error("items broke")) : db.query(sql, params),
			} as unknown as Client;
			return createOrder(broken, carol.orgId, carol.userId, {
				customer: "Bilal Store",
				items: [{ product: "Basmati Rice 5kg", quantity: 1 }],
			});
		});
		await expect(attempt).rejects.toThrow("items broke");
		expect(await orderCount(carol)).toBe(before);
	});

	it("two orders at the same moment get two different numbers", async () => {
		const order = { customer: "Bilal Store", items: [{ product: "Basmati Rice 5kg", quantity: 1 }] };
		const replies = await Promise.all([call(carol, "create_order", order), call(carol, "create_order", order)]);
		const numbers = replies.map((reply) => reply.result?.structuredContent?.order_no);
		expect(numbers.every((number) => /^SO-\d+$/.test(String(number)))).toBe(true);
		expect(new Set(numbers).size).toBe(2);
	});

	it("tenant isolation: Dave can't order for Carol's customer, and the error shows none of her names", async () => {
		const reply = await call(dave, "create_order", {
			customer: "Bilal Store",
			items: [{ product: "Basmati Rice 5kg", quantity: 1 }],
		});
		expect(reply.result?.isError).toBe(true);
		expect(textOf(reply)).toContain("(none yet)");
		expect(await orderCount(dave)).toBe(0);
	});
});
