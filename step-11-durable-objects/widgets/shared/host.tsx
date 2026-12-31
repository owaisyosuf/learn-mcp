// What every widget needs: the connection to the AI app (the "host") and its colours.
import { type App, useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { type ReactNode, StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { z } from "zod";
import type { OrdersPage } from "../../src/widget-data.ts";
import "./styles.css";

// zod normally writes itself faster code while running. The sandbox forbids that, so switch it off.
z.config({ jitless: true });

export type HostState<T> =
	| { status: "waiting" }
	| { status: "failed"; message: string }
	| { status: "ready"; app: App; data: T };

// Connects to the host and waits for the result of the tool that opened this screen.
// onData also gets each result, so a widget can reset what it keeps.
export function useToolResult<T>(name: string, schema: z.ZodType<T>, onData?: (data: T) => void): HostState<T> {
	const [result, setResult] = useState<{ data: T } | { problem: string }>();
	const { app, error } = useApp({
		appInfo: { name, version: "1.0.0" },
		capabilities: {},
		// Before connecting, so a result that arrives at once is not missed.
		onAppCreated: (created) => {
			created.ontoolresult = (reply) => {
				if (reply.isError) return setResult({ problem: "This request didn't work. The reply in the chat says why." });
				const checked = schema.safeParse(reply.structuredContent);
				if (!checked.success) return setResult({ problem: "This screen couldn't read the result. The reply in the chat still has the answer." });
				onData?.(checked.data);
				setResult({ data: checked.data });
			};
			created.ontoolcancelled = () => setResult({ problem: "This request was cancelled." });
		},
	});
	useHostStyles(app, app?.getHostContext());

	if (error) return { status: "failed", message: "This screen couldn't connect to the chat." };
	if (result && "problem" in result) return { status: "failed", message: result.problem };
	if (!app || !result) return { status: "waiting" };
	return { status: "ready", app, data: result.data };
}

export function mount(widget: ReactNode): void {
	createRoot(document.getElementById("root")!).render(<StrictMode>{widget}</StrictMode>);
}

export function money(amount: number, currency: string): string {
	try {
		return new Intl.NumberFormat("en", { style: "currency", currency, minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(amount);
	} catch {
		return `${amount} ${currency}`; // a currency code the browser doesn't know
	}
}

// Dates arrive as YYYY-MM-DD. Read and shown as UTC, so no time zone moves them by a day.
export const day = (date: string) =>
	new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

// "1 Dec 2026 to 31 Dec 2026 · customer: ali", or `none` when nothing was filtered.
export function describeFilters({ from, to, customer, product }: OrdersPage["filters"], none: string): string {
	const parts = [
		from && to ? `${day(from)} to ${day(to)}` : from ? `from ${day(from)}` : to ? `up to ${day(to)}` : "",
		customer && `customer: ${customer}`,
		product && `product: ${product}`,
	].filter(Boolean);
	return parts.length ? parts.join(" · ") : none;
}
