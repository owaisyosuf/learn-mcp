// Plays the AI app: it puts the built widget in a sandbox, sends it a sample tool result, and
// answers its tool calls with sample data. The messages are the real MCP Apps ones.
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import type { CallToolResult } from "@modelcontextprotocol/client";
import orderForm from "../dist/order-form.html?raw";
import ordersTable from "../dist/orders-table.html?raw";
import salesChart from "../dist/sales-chart.html?raw";
import taskStatus from "../dist/task-status.html?raw";
import { type State, STATES } from "./samples.ts";

const WIDGETS: Record<State["widget"], string> = { "orders-table": ordersTable, "sales-chart": salesChart, "order-form": orderForm, "task-status": taskStatus };

// As strict as a real host: no website can be reached, only what is inside the file runs.
const CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:">`;

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const picker = byId<HTMLSelectElement>("state");
const dark = byId<HTMLInputElement>("dark");
const log = byId("log");
let bridge: AppBridge | undefined;

async function show(): Promise<void> {
	const state = STATES[picker.value]!;
	const theme = dark.checked ? "dark" : "light";
	document.documentElement.dataset.theme = theme;
	log.textContent = "";
	await bridge?.close();

	const frame = document.createElement("iframe");
	frame.title = "The widget";
	frame.setAttribute("sandbox", "allow-scripts");
	byId("frame").replaceChildren(frame);

	const host = new AppBridge(null, { name: "preview", version: "1.0.0" }, { serverTools: {}, updateModelContext: { text: {} } }, { hostContext: { theme } });
	bridge = host;
	host.onsizechange = ({ height }) => {
		if (height) frame.style.height = `${height}px`;
	};
	host.oncalltool = async (params): Promise<CallToolResult> => {
		log.textContent += `${params.name} ${JSON.stringify(params.arguments)}\n`;
		await new Promise((resolve) => setTimeout(resolve, 400)); // like a real call
		return state.answer(params.name, params.arguments ?? {});
	};
	host.onupdatemodelcontext = async ({ content }) => {
		log.textContent += `told the model: ${JSON.stringify(content)}\n`;
		return {};
	};
	host.oninitialized = async () => {
		await host.sendToolInput({ arguments: {} });
		if (state.result) await host.sendToolResult(state.result);
	};
	await host.connect(new PostMessageTransport(frame.contentWindow!, frame.contentWindow!));
	frame.srcdoc = WIDGETS[state.widget].replace("<head>", () => `<head>${CSP}`);
}

for (const name of Object.keys(STATES)) picker.add(new Option(name));
picker.value = new URLSearchParams(location.search).get("state") ?? picker.value;
dark.checked = new URLSearchParams(location.search).has("dark");
picker.onchange = dark.onchange = () => void show();
void show();
