// The screen for open_order_form. Nothing is saved until the user presses Save order; then the
// form calls create_order through the AI app, as the signed-in user. The server sets the order
// number and the prices, and checks everything again: this form is only for convenience.
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useRef, useState } from "react";
import {
	type CreatedOrder,
	createdOrderSchema,
	MAX_ORDER_LINES,
	MAX_QUANTITY,
	NOTHING_SAVED,
	type OrderForm,
	orderFormSchema,
} from "../../src/widget-data.ts";
import { day, money, mount, useToolResult } from "../shared/host.tsx";
import "./order-form.css";

interface Line {
	key: number;
	product: string;
	quantity: string; // as typed
}

type Saving =
	| { step: "editing"; problem?: string }
	| { step: "saving" }
	| { step: "saved"; order: CreatedOrder }
	| { step: "unknown" }; // it may or may not have been saved

const quantityOf = (line: Line) => (/^\d{1,5}$/.test(line.quantity) ? Number(line.quantity) : 0);

function problemWith(customer: string, lines: Line[]): string | undefined {
	if (!customer) return "Choose a customer.";
	if (lines.some((line) => !line.product)) return "Choose a product on every line, or remove the empty line.";
	if (new Set(lines.map((line) => line.product)).size < lines.length) return "A product is listed twice. Put the full quantity on one line.";
	if (lines.some((line) => quantityOf(line) < 1 || quantityOf(line) > MAX_QUANTITY)) {
		return `Every quantity must be a whole number from 1 to ${MAX_QUANTITY.toLocaleString("en")}.`;
	}
	return undefined;
}

function Receipt({ order, currency }: { order: CreatedOrder; currency: string }) {
	return (
		<main>
			<h1 role="status">Order {order.order_no} is saved</h1>
			<p className="muted">{order.customer}, {day(order.order_date)}</p>
			<div className="scroll">
				<table>
					<thead>
						<tr><th scope="col">Product</th><th scope="col" className="number">Quantity</th><th scope="col" className="number">Price</th><th scope="col" className="number">Total</th></tr>
					</thead>
					<tbody>
						{order.items.map((item) => (
							<tr key={item.product}>
								<th scope="row">{item.product}</th>
								<td className="number">{item.quantity.toLocaleString("en")}</td>
								<td className="number">{money(item.unit_price, currency)}</td>
								<td className="number">{money(item.line_total, currency)}</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
			<p className="sum">Total {money(order.total, currency)}</p>
		</main>
	);
}

function Form({ app, form }: { app: App; form: OrderForm }) {
	const nextKey = useRef(1);
	const newLine = (product = "", quantity = "1"): Line => ({ key: nextKey.current++, product, quantity });

	const [customer, setCustomer] = useState(form.prefill.customer ?? "");
	const [lines, setLines] = useState<Line[]>(() =>
		form.prefill.items.length ? form.prefill.items.map((item) => newLine(item.product, String(item.quantity))) : [newLine()],
	);
	const [saving, setSaving] = useState<Saving>({ step: "editing" });
	// A second click can come before React has redrawn the button, so this is checked at once.
	const busy = useRef(false);

	const priceOf = (line: Line) => form.products.find((product) => product.name === line.product)?.price ?? 0;
	const total = lines.reduce((sum, line) => sum + priceOf(line) * quantityOf(line), 0);
	const change = (key: number, part: Partial<Line>) => setLines(lines.map((line) => (line.key === key ? { ...line, ...part } : line)));

	async function save() {
		if (busy.current) return;
		const problem = problemWith(customer, lines);
		if (problem) return setSaving({ step: "editing", problem });

		busy.current = true;
		setSaving({ step: "saving" });
		let order: CreatedOrder;
		try {
			const reply = await app.callServerTool({
				name: "create_order",
				arguments: { customer, items: lines.map((line) => ({ product: line.product, quantity: quantityOf(line) })) },
			});
			const text = reply.content.map((part) => (part.type === "text" ? part.text : "")).join(" ");
			if (reply.isError && text.endsWith(NOTHING_SAVED)) {
				busy.current = false;
				return setSaving({ step: "editing", problem: text });
			}
			// Any other error, or an answer we can't read, throws: the order may exist.
			if (reply.isError) throw new Error("create_order answered with an error");
			order = createdOrderSchema.parse(reply.structuredContent);
		} catch {
			return setSaving({ step: "unknown" });
		}
		setSaving({ step: "saved", order });
		// Tell the model, or it might save the same order again. Not every app supports this.
		await app
			.updateModelContext({
				content: [{ type: "text", text: `The user saved order ${order.order_no} for ${order.customer} with the order form, total ${order.total} ${form.currency}. Don't create it again.` }],
			})
			.catch(() => {});
	}

	if (saving.step === "saved") return <Receipt order={saving.order} currency={form.currency} />;
	if (saving.step === "unknown") {
		return (
			<main>
				<h1>New order</h1>
				<p role="alert" className="problem">
					No clear answer came back, so this order may or may not be saved. Ask in the chat for today's orders before you enter it again.
				</p>
			</main>
		);
	}

	const waiting = saving.step === "saving";
	return (
		<main>
			<h1>New order</h1>
			{form.prefill.not_found.length > 0 && <p className="muted">Not found, so left out: {form.prefill.not_found.join(", ")}</p>}
			{/* No <form>: AI apps run screens in a sandbox where a form's submit event may never fire. */}
			<div role="group" aria-label="New order">
				<fieldset disabled={waiting}>
					<label className="field">
						Customer
						<select value={customer} onChange={(event) => setCustomer(event.target.value)}>
							<option value="">Choose a customer</option>
							{form.customers.map((c) => <option key={c.email} value={c.email}>{c.name} ({c.city})</option>)}
						</select>
					</label>
					{lines.map((line, i) => (
						<div key={line.key} className="line" role="group" aria-label={`Product ${i + 1}`}>
							<label className="field product">
								Product
								<select value={line.product} onChange={(event) => change(line.key, { product: event.target.value })}>
									<option value="">Choose a product</option>
									{form.products.map((p) => <option key={p.name} value={p.name}>{p.name}, {money(p.price, form.currency)}</option>)}
								</select>
							</label>
							<label className="field quantity">
								Quantity
								<input type="number" inputMode="numeric" min={1} max={MAX_QUANTITY} step={1} value={line.quantity} onChange={(event) => change(line.key, { quantity: event.target.value })} />
							</label>
							{lines.length > 1 && (
								<button type="button" aria-label={`Remove product ${i + 1}`} onClick={() => setLines(lines.filter((other) => other.key !== line.key))}>Remove</button>
							)}
						</div>
					))}
					{lines.length < MAX_ORDER_LINES && <button type="button" onClick={() => setLines([...lines, newLine()])}>Add a product</button>}
				</fieldset>
				{(form.more_customers || form.more_products) && (
					<p className="muted">These lists don't show everything. If a name is missing, give the order in the chat.</p>
				)}
				<div className="bar end">
					<p className="sum">Total {money(total, form.currency)}</p>
					<button type="button" className="main" aria-disabled={waiting} onClick={() => void save()}>{waiting ? "Saving…" : "Save order"}</button>
				</div>
				{saving.step === "editing" && saving.problem && <p role="alert" className="problem">{saving.problem}</p>}
			</div>
		</main>
	);
}

function OrderFormWidget() {
	// A new result from the chat starts a fresh form.
	const [version, setVersion] = useState(0);
	const host = useToolResult("Stockroom order form", orderFormSchema, () => setVersion((n) => n + 1));
	if (host.status === "waiting") return <main><p role="status" className="muted">Opening the form…</p></main>;
	if (host.status === "failed") return <main><p role="alert" className="problem">{host.message}</p></main>;
	return <Form key={version} app={host.app} form={host.data} />;
}

mount(<OrderFormWidget />);
