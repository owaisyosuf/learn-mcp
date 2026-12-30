// The screen for list_orders: one page of orders, with buttons to turn the page.
// React shows every name as plain text, so a customer called "<img ...>" can't run anything.
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useRef, useState } from "react";
import { type OrdersPage, ordersPageSchema } from "../../src/widget-data.ts";
import { day, describeFilters, money, mount, useToolResult } from "../shared/host.tsx";
import "./orders-table.css";

// The next page comes from our own list_orders, called through the AI app. The widget holds no
// token and sends no company: the server works that out from the signed-in user, as always.
async function fetchNext(app: App, page: OrdersPage): Promise<OrdersPage> {
	const filters = Object.fromEntries(Object.entries(page.filters).filter(([, value]) => value !== null));
	const reply = await app.callServerTool({
		name: "list_orders",
		arguments: { ...filters, limit: page.limit, cursor: page.next_cursor },
	});
	if (reply.isError) throw new Error("list_orders answered with an error");
	return ordersPageSchema.parse(reply.structuredContent);
}

function OrdersTable() {
	// Pages already seen stay here, so "Previous" needs no call.
	const [pages, setPages] = useState<OrdersPage[]>([]);
	const [index, setIndex] = useState(0);
	const [loading, setLoading] = useState(false);
	const [problem, setProblem] = useState("");
	// Counts results from the chat, so a slow "next page" can't land in a newer list.
	const list = useRef(0);

	const host = useToolResult("Stockroom orders table", ordersPageSchema, (first) => {
		list.current += 1;
		setPages([first]);
		setIndex(0);
		setLoading(false);
		setProblem("");
	});

	if (host.status === "waiting") return <main><p role="status" className="muted">Loading orders…</p></main>;
	if (host.status === "failed") return <main><p role="alert" className="problem">{host.message}</p></main>;

	const page = pages[index] ?? host.data;
	const canGoBack = index > 0 && !loading;
	const canGoOn = page.next_cursor !== null && !loading;

	async function next(app: App) {
		if (!canGoOn) return;
		setProblem("");
		if (pages[index + 1]) return setIndex(index + 1);
		const asked = list.current;
		setLoading(true);
		try {
			const more = await fetchNext(app, page);
			if (asked !== list.current) return;
			setPages((seen) => [...seen, more]);
			setIndex(index + 1);
		} catch {
			if (asked === list.current) setProblem("The next page didn't load. Try again, or ask for it in the chat.");
		} finally {
			if (asked === list.current) setLoading(false);
		}
	}

	if (page.orders.length === 0) {
		return (
			<main>
				<h1>Orders</h1>
				<p className="muted">{describeFilters(page.filters, "All orders, newest first")}</p>
				<p className="empty">No orders match. Try a wider date range or a shorter part of the name.</p>
			</main>
		);
	}

	return (
		<main>
			<h1 id="title">Orders</h1>
			<p className="muted">{describeFilters(page.filters, "All orders, newest first")}</p>
			{/* On a narrow screen the table scrolls sideways (Items last, so the total stays in view); tabIndex lets the keyboard scroll it too. */}
			<div className="scroll" role="region" aria-labelledby="title" tabIndex={0}>
				<table aria-labelledby="title">
					<thead>
						<tr>
							<th scope="col">Order</th>
							<th scope="col">Date</th>
							<th scope="col">Customer</th>
							<th scope="col" className="number">Total</th>
							<th scope="col">Items</th>
						</tr>
					</thead>
					<tbody>
						{page.orders.map((order) => (
							<tr key={order.order_no}>
								<th scope="row">{order.order_no}</th>
								<td className="nowrap">{day(order.order_date)}</td>
								<td>{order.customer}<div className="muted">{order.city}</div></td>
								<td className="number">{money(order.total, page.currency)}</td>
								<td>{order.items.map((item) => <div key={item}>{item}</div>)}</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
			<div className="bar">
				<p role="status" className="muted">
					{loading ? "Loading the next page…" : `Page ${index + 1}, ${page.orders.length} orders`}
				</p>
				<div className="bar">
					{/* aria-disabled, not disabled: a disabled button would drop the keyboard's place. */}
					<button type="button" aria-disabled={!canGoBack} onClick={() => { if (canGoBack) { setProblem(""); setIndex(index - 1); } }}>
						Previous page
					</button>
					<button type="button" aria-disabled={!canGoOn} onClick={() => void next(host.app)}>
						Next page
					</button>
				</div>
			</div>
			{problem && <p role="alert" className="problem">{problem}</p>}
		</main>
	);
}

mount(<OrdersTable />);
