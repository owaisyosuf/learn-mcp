// Made-up results for the preview page: one for every state a widget can be in.
import type { CallToolResult } from "@modelcontextprotocol/client";
import { type CreatedOrder, NOTHING_SAVED, type OrderForm, type OrdersPage, type ReportStatus, type SalesSummary } from "../../src/widget-data.ts";

export interface State {
	widget: "orders-table" | "sales-chart" | "order-form" | "task-status";
	result?: CallToolResult; // left out: the tool is still running
	answer: (tool: string, args: Record<string, unknown>) => CallToolResult;
}

const ok = (data: object): CallToolResult => ({ content: [{ type: "text", text: "sample" }], structuredContent: { ...data } });
const failed: CallToolResult = { isError: true, content: [{ type: "text", text: "The sales database is not available." }] };

const shops = [["Ali Traders", "Karachi"], ["Bilal Store", "Multan"], ["Madina Super Mart", "Lahore"]] as const;
const orders = Array.from({ length: 25 }, (_, i): OrdersPage["orders"][number] => {
	const [customer, city] = shops[i % 3]!;
	const quantity = 1 + (i % 4);
	return {
		order_no: `SO-${1077 - i}`,
		order_date: `2026-12-${String(28 - i).padStart(2, "0")}`,
		customer,
		city,
		items: [`${quantity} x Basmati Rice 5kg @ 1550`, ...(i % 2 ? ["2 x Chakki Atta 10kg @ 1200.50"] : [])],
		total: quantity * 1550 + (i % 2 ? 2401 : 0),
	};
});

const noFilters = { from: null, to: null, customer: null, product: null };
const page = (start: number, filters: OrdersPage["filters"] = noFilters): OrdersPage => ({
	orders: orders.slice(start, start + 10),
	next_cursor: start + 10 < orders.length ? String(start + 10) : null,
	currency: "PKR",
	filters,
	limit: 10,
});
// Like the server, it repeats the filters it was asked with.
const turnPage: State["answer"] = (_tool, args) => {
	const asked = (name: string) => (typeof args[name] === "string" ? args[name] : null);
	return ok(page(Number(args.cursor), { from: asked("from"), to: asked("to"), customer: asked("customer"), product: asked("product") }));
};

const hostile = `<img src=x onerror="document.body.textContent='HACKED'">`;

const row = (name: string, revenue: number) => ({ name, revenue, units: Math.round(revenue / 1200), orders: Math.round(revenue / 9000) });
const summary = (group_by: SalesSummary["group_by"], rows: SalesSummary["rows"], groups_not_shown = 0): SalesSummary => ({
	group_by,
	rows,
	total: { orders: 77, units: 640, revenue: rows.reduce((sum, r) => sum + r.revenue, 0) },
	groups_not_shown,
	currency: "PKR",
	filters: noFilters,
});
// No sales in October, and a new year in between.
const months = summary("month", [
	row("2027-02", 98500), row("2027-01", 141200), row("2026-12", 187300), row("2026-11", 92000),
	row("2026-09", 64100), row("2026-08", 120750.5), row("2026-07", 88000),
]);

const form: OrderForm = {
	customers: shops.map(([name, city]) => ({ name, city, email: `${name.toLowerCase().replaceAll(" ", ".")}@example.com` })),
	products: [{ name: "Basmati Rice 5kg", price: 1550 }, { name: "Chakki Atta 10kg", price: 1200.5 }, { name: "Black Tea 500g", price: 690 }],
	more_customers: false,
	more_products: false,
	currency: "PKR",
	prefill: { customer: null, items: [], not_found: [] },
};
const prefilled = { ...form, prefill: { customer: "bilal.store@example.com", items: [{ product: "Basmati Rice 5kg", quantity: 5 }], not_found: ["Sugar 1kg"] } };
const save: State["answer"] = (_tool, args) => {
	const items = (args.items as { product: string; quantity: number }[]).map((item) => {
		const unit_price = form.products.find((p) => p.name === item.product)!.price;
		return { ...item, unit_price, line_total: unit_price * item.quantity };
	});
	const order: CreatedOrder = {
		order_no: "SO-1078",
		order_date: "2026-12-29",
		customer: form.customers.find((c) => c.email === args.customer)!.name,
		items,
		total: items.reduce((sum, item) => sum + item.line_total, 0),
	};
	return ok(order);
};
const refuse: State["answer"] = () => ({ isError: true, content: [{ type: "text", text: `No product called "Basmati Rice 5kg". ${NOTHING_SAVED}` }] });

const report = (changes: Partial<ReportStatus> = {}): ReportStatus => ({
	run_id: "sample-run", period: "2026-01 to 2026-06", status: "running", finished: false, current_step: "waiting to start", stopped_reason: null,
	started_by_you: true, started_at: "2027-01-02T08:00:00.000Z", updated_at: "2027-01-02T08:00:00.000Z", to_confirm: null, summary: null, ...changes,
});
const best = (name: string, revenue: number) => ({ name, orders: 9, units: 30, revenue });
const reportSummary: ReportStatus["summary"] = {
	currency: "PKR",
	total: { orders: 41, units: 212, revenue: 412350.5 },
	best_month: best("2026-03", 98500),
	top_products: [best("Basmati Rice 5kg", 212350), best("Chakki Atta 10kg", 143000), best("Black Tea 500g", 57000.5)],
	top_customers: [best("Ali Traders", 180000), best("Madina Super Mart", 130000), best("Bilal Store", 102350.5)],
};
const ready = report({ status: "waiting_for_approval", current_step: "waiting for an admin to approve it", summary: reportSummary });
// Two pages, and then the report.
const makeReport = (): State["answer"] => {
	let asked = 0;
	return () => ok([report({ current_step: "reading orders, page 1 of 2" }), report({ current_step: "reading orders, page 2 of 2" }), ready][Math.min(asked++, 2)]!);
};

export const STATES: Record<string, State> = {
	"orders: three pages": {
		widget: "orders-table",
		result: ok(page(0, { from: "2026-12-01", to: "2026-12-31", customer: "a", product: null })),
		answer: turnPage,
	},
	"orders: none found": { widget: "orders-table", result: ok({ ...page(0), orders: [], next_cursor: null }), answer: turnPage },
	"orders: next page fails": { widget: "orders-table", result: ok(page(0)), answer: () => failed },
	"orders: page code in a name": {
		widget: "orders-table",
		result: ok({ ...page(20), orders: [{ ...orders[0]!, customer: hostile, city: hostile, items: [hostile] }] }),
		answer: turnPage,
	},
	"orders: tool error": { widget: "orders-table", result: failed, answer: turnPage },
	"orders: unreadable result": { widget: "orders-table", result: ok({ orders: "?" }), answer: turnPage },
	"orders: still loading": { widget: "orders-table", answer: turnPage },
	"chart: months": { widget: "sales-chart", result: ok(months), answer: () => failed },
	"chart: one month": { widget: "sales-chart", result: ok(summary("month", [row("2026-12", 187300)])), answer: () => failed },
	"chart: products": {
		widget: "sales-chart",
		result: ok(summary("product", [row("Basmati Rice 5kg", 212350), row("Chakki Atta 10kg", 143000), row("A very long product name that does not fit on one line of a phone, 10kg", 51000), row("Matches", 90)], 3)),
		answer: () => failed,
	},
	"chart: page code in a name": { widget: "sales-chart", result: ok(summary("customer", [row(hostile, 5000)])), answer: () => failed },
	"chart: no sales": { widget: "sales-chart", result: ok(summary("month", [])), answer: () => failed },
	"report: being made, then ready": { widget: "task-status", result: ok(report()), answer: makeReport() },
	"report: waits for a yes": { widget: "task-status", result: ok(report({ status: "needs_confirmation", to_confirm: { months: 18, orders: 77 } })), answer: () => ok(report({ status: "needs_confirmation", to_confirm: { months: 18, orders: 77 } })) },
	"report: a check fails": { widget: "task-status", result: ok(report()), answer: () => failed },
	"report: ready, for an admin": { widget: "task-status", result: ok(ready), answer: () => failed },
	"report: ready, for a member": { widget: "task-status", result: ok({ ...ready, summary: null }), answer: () => failed },
	"report: published, page code in a name": { widget: "task-status", result: ok({ ...ready, status: "published", finished: true, summary: { ...reportSummary, top_customers: [best(hostile, 5000)] } }), answer: () => failed },
	"report: cancelled": { widget: "task-status", result: ok(report({ status: "cancelled", finished: true, stopped_reason: "The user cancelled it." })), answer: () => failed },
	"form: empty": { widget: "order-form", result: ok(form), answer: save },
	"form: already filled in": { widget: "order-form", result: ok(prefilled), answer: save },
	"form: the server refuses": { widget: "order-form", result: ok(prefilled), answer: refuse },
	"form: no clear answer": { widget: "order-form", result: ok(prefilled), answer: () => failed },
};
