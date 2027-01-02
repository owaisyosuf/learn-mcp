// The screens (MCP Apps). Each one is a single HTML file with React inside, made by
// `npm run build:widgets` and served as a ui:// resource. A tool names its screen in
// _meta.ui.resourceUri, and the AI app shows it with the tool's result.
//
// The files hold no company data: they are the same for everyone. The data comes only from
// tool calls, which check the user's company each time.
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import orderFormHtml from "../widgets/dist/order-form.html?raw";
import ordersTableHtml from "../widgets/dist/orders-table.html?raw";
import salesChartHtml from "../widgets/dist/sales-chart.html?raw";
import taskStatusHtml from "../widgets/dist/task-status.html?raw";

// AI apps keep a copy of a screen under its address. Raise the number when a screen changes,
// so they fetch the new one.
export const ORDERS_TABLE = "ui://stockroom/orders-table-v1.html";
export const SALES_CHART = "ui://stockroom/sales-chart-v1.html";
export const ORDER_FORM = "ui://stockroom/order-form-v1.html";
export const TASK_STATUS = "ui://stockroom/task-status-v1.html";

const WIDGETS = [
	{ uri: ORDERS_TABLE, name: "Orders table", html: ordersTableHtml, description: "The orders table that list_orders shows, with a button for the next page." },
	{ uri: SALES_CHART, name: "Sales chart", html: salesChartHtml, description: "The bar chart that get_sales_summary shows, by month, product or customer." },
	{ uri: ORDER_FORM, name: "Order form", html: orderFormHtml, description: "The form that open_order_form shows. Its Save order button calls create_order." },
	{ uri: TASK_STATUS, name: "Report status", html: taskStatusHtml, description: "How a sales report is going, and then the finished report. generate_sales_report and get_report_status show it, and while the report is being made it calls get_report_status again." },
];

export function registerWidgets(server: McpServer): void {
	for (const { uri, name, html, description } of WIDGETS) {
		registerAppResource(server, name, uri, { description }, () => ({
			contents: [
				{
					uri,
					mimeType: RESOURCE_MIME_TYPE,
					text: html,
					// Empty lists: the screen may reach no website at all. Its only way out is a tool call through the AI app.
					_meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } },
				},
			],
		}));
	}
}
