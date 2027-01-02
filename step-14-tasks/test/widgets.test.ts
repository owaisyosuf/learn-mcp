// The screens as an AI app sees them: which tool names which screen, what the ui:// resource
// serves, and that a page asked for by the widget obeys the same rules as any other call.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../db/seed-demo.ts";
import { withDb } from "../src/db.ts";
import {
	createdOrderSchema,
	NOTHING_SAVED,
	orderFormSchema,
	type OrdersPage,
	ordersPageSchema,
	salesSummarySchema,
} from "../src/widget-data.ts";
import { ORDER_FORM, ORDERS_TABLE, SALES_CHART, TASK_STATUS } from "../src/widgets.ts";
import { connectTestUser, type TestUser } from "./auth-helpers.ts";
import { call, markAsSecret, removeCompanies, send, textOf, type ToolReply } from "./mcp-helpers.ts";

const pageOf = (reply: ToolReply): OrdersPage => ordersPageSchema.parse(reply.result?.structuredContent);

describe.skipIf(env.OWNER_DATABASE_URL === "")("widgets", () => {
	let alice: TestUser; // her company has the demo data
	let bob: TestUser; // so does his, with every name marked SECRET

	beforeAll(async () => {
		[alice, bob] = await Promise.all([connectTestUser("alice.widgets@example.com"), connectTestUser("bob.widgets@example.com")]);
		await Promise.all([alice, bob].map((user) => withDb(env.OWNER_DATABASE_URL, (db) => copyDemoData(db, user.orgId))));
		await markAsSecret(bob.orgId);
	});
	afterAll(async () => {
		if (alice && bob) await removeCompanies([alice.orgId, bob.orgId]);
	});

	it("five tools name a screen, and each screen needs nothing from outside", async () => {
		const list = (await send(alice, "tools/list", {})) as {
			result: { tools: { name: string; _meta?: { ui?: { resourceUri?: string } } }[] };
		};
		const screens = Object.fromEntries(list.result.tools.flatMap(({ name, _meta }) => (_meta?.ui?.resourceUri ? [[name, _meta.ui.resourceUri]] : [])));
		expect(screens).toEqual({ list_orders: ORDERS_TABLE, get_sales_summary: SALES_CHART, open_order_form: ORDER_FORM, generate_sales_report: TASK_STATUS, get_report_status: TASK_STATUS });

		for (const uri of Object.values(screens)) {
			const read = (await send(alice, "resources/read", { uri, name: uri })) as {
				result: { contents: { mimeType: string; text: string; _meta: unknown }[] };
			};
			const file = read.result.contents[0]!;
			expect(file.mimeType).toBe("text/html;profile=mcp-app");
			expect(file._meta).toMatchObject({ ui: { csp: { connectDomains: [], resourceDomains: [] } } });
			expect(file.text).not.toMatch(/<(script|link|img)[^>]+(src|href)=["']?http/);
		}
	});

	it("gives the widget what it needs, and keeps a text answer for apps without screens", async () => {
		const reply = await call(alice, "list_orders", { customer: "ali", from: "2026-01-01", limit: 2 });
		const page = pageOf(reply);
		expect(page).toMatchObject({ currency: "PKR", limit: 2, filters: { customer: "ali", from: "2026-01-01", to: null, product: null } });
		for (const order of page.orders) expect(textOf(reply)).toContain(order.order_no);
	});

	it("turning the page keeps the filters", async () => {
		const first = pageOf(await call(alice, "list_orders", { customer: "ali tra", limit: 2 }));
		const second = pageOf(await call(alice, "list_orders", { customer: first.filters.customer, limit: first.limit, cursor: first.next_cursor }));
		expect(second.orders).toHaveLength(2);
		expect(second.orders.every((order) => order.customer === "Ali Traders")).toBe(true);
		expect(second.orders[0]!.order_no).not.toBe(first.orders[0]!.order_no);
	});

	it("a bookmark from another company opens only the caller's own orders", async () => {
		const bobs = pageOf(await call(bob, "list_orders", { limit: 5 }));
		expect(JSON.stringify(bobs)).toContain("SECRET");
		const reply = await call(alice, "list_orders", { limit: 50, cursor: bobs.next_cursor });
		expect(pageOf(reply).orders.length).toBeGreaterThan(0);
		expect(JSON.stringify(reply)).not.toContain("SECRET");
	});

	it("the chart gets the currency and the filters, and its rows add up to the total", async () => {
		const reply = await call(alice, "get_sales_summary", { group_by: "month", from: "2026-01-01", limit: 50 });
		const summary = salesSummarySchema.parse(reply.result?.structuredContent);
		expect(summary).toMatchObject({ currency: "PKR", filters: { from: "2026-01-01", to: null }, groups_not_shown: 0 });
		expect(summary.rows.reduce((sum, row) => sum + row.revenue, 0)).toBe(summary.total.revenue);
		expect(textOf(reply)).toContain(`revenue ${summary.total.revenue}`);
	});

	it("open_order_form fills in what the user said, saves nothing, and what it offers can be ordered", async () => {
		const count = async () => (await call(alice, "describe_schema")).result?.structuredContent;
		const before = await count();
		const reply = await call(alice, "open_order_form", {
			customer: "bilal store",
			items: [{ product: "basmati rice 5KG", quantity: 5 }, { product: "Moon Dust", quantity: 1 }],
		});
		const form = orderFormSchema.parse(reply.result?.structuredContent);
		const bilal = form.customers.find((customer) => customer.name === "Bilal Store")!;
		expect(form.prefill).toEqual({ customer: bilal.email, items: [{ product: "Basmati Rice 5kg", quantity: 5 }], not_found: ["Moon Dust"] });
		expect(form).toMatchObject({ currency: "PKR", more_customers: false, more_products: false });
		expect(await count()).toEqual(before);

		// Exactly the call the form's Save order button makes.
		const saved = await call(alice, "create_order", { customer: form.prefill.customer, items: form.prefill.items });
		const order = createdOrderSchema.parse(saved.result?.structuredContent);
		const price = form.products.find((product) => product.name === "Basmati Rice 5kg")!.price;
		expect(order).toMatchObject({ customer: "Bilal Store", total: price * 5 });
	});

	it("the form can't be opened on, or used for, another company's customer or product", async () => {
		const reply = await call(alice, "open_order_form", { customer: "SECRET Bilal Store", items: [{ product: "SECRET Basmati Rice 5kg", quantity: 1 }] });
		const { prefill, ...lists } = orderFormSchema.parse(reply.result?.structuredContent);
		// It repeats the two names Alice sent, and nothing else of Bob's.
		expect(prefill).toEqual({ customer: null, items: [], not_found: ["SECRET Bilal Store", "SECRET Basmati Rice 5kg"] });
		expect(JSON.stringify(lists)).not.toMatch(/secret/i);

		const bobs = orderFormSchema.parse((await call(bob, "open_order_form")).result?.structuredContent);
		const stolen = await call(alice, "create_order", { customer: bobs.customers[0]!.email, items: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
		expect(stolen.result?.isError).toBe(true);
		// The form offers "try again" only after an error that ends like this.
		expect(textOf(stolen).endsWith(NOTHING_SAVED)).toBe(true);
	});
});
