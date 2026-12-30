import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { createAuth, ROLES } from "./auth.ts";
import { tenantDatabase } from "./router.ts";
import { resolveTenant, type TenantContext, type TenantResult } from "./tenant.ts";
import { forTenant, logDbError } from "./db.ts";
import { companiesOf, invitationsFor, inviteMember, MemberProblem, removeMember } from "./members.ts";
import { chooseCompanyPage, consentPage, invitationsPage, loginPage } from "./pages.ts";
import { embed, workerEmbedder } from "./embeddings.ts";
import { embedDocument, MAX_TEXT, type PolicyDocument, PolicyProblem, saveDocument, splitPolicy } from "./policies.ts";
import { MAX_PASSAGES, MAX_PRODUCTS, searchPolicies, searchProducts } from "./search.ts";
import { CURRENCIES, getSettings, type Settings, settingsSchema, updateSettings } from "./settings.ts";
import {
	createOrder,
	decodeCursor,
	listOrders,
	type OrderFilters,
	orderFormData,
	OrderProblem,
	salesSummary,
} from "./orders.ts";
import {
	answerQuestion,
	BUSINESS_QUESTIONS,
	COMPARISON_MEANINGS,
	COMPARISONS,
	compareDesigns,
	describeSchema,
	QUESTION_MEANINGS,
	type Row,
} from "./sales.ts";
import {
	createdOrderSchema,
	MAX_ORDER_LINES,
	MAX_QUANTITY,
	NOTHING_SAVED,
	orderFormSchema,
	ordersPageSchema,
	salesSummarySchema,
	SUMMARY_GROUPS,
} from "./widget-data.ts";
import { MAX_LINE, MAX_LINES, playbookInput, playbookSchema, updatePlaybook } from "./playbook.ts";
import { registerSkills } from "./skills.ts";
import { ORDER_FORM, ORDERS_TABLE, registerWidgets, SALES_CHART } from "./widgets.ts";

// An error the model can act on: what went wrong, then what to do next.
function toolError(text: string) {
	return { isError: true, content: [{ type: "text" as const, text }] };
}

// What a member hears from an admin's tool. undefined means: go ahead.
// Checked in the tool, on every call: hiding a tool from a list would not stop a direct call.
const adminsOnly = (tenant: TenantContext, action: string) =>
	tenant.role === "admin"
		? undefined
		: toolError(`Forbidden (403): only company admins can ${action}. Your role is member. Ask an admin of your company.`);

const settingsAsText = (s: Settings) =>
	`Currency: ${s.currency}\nFiscal year starts in month: ${s.fiscal_year_start_month}\nLarge sale threshold: ${s.sales_threshold ?? "not set"}`;

// A database result as short text lines, for the model to read.
function rowsAsText(rows: Row[]): string {
	return rows
		.map((row) =>
			Object.entries(row)
				.map(([key, value]) => `${key}: ${value}`)
				.join(", "),
		)
		.join("\n");
}

// Neon may be asleep or unreachable. Tell the model plainly, without the details.
function databaseError(tenant: TenantContext, error: unknown) {
	logDbError("sales query failed", tenant, error);
	return toolError(
		"The sales database could not be reached or the query failed. Try again in a moment; if it keeps failing, tell the user the sales data is unavailable.",
	);
}

const NO_DATA =
	"Your company has no sales data yet. An admin can load the demo data with `npm run db:seed -- <org ID>` (see NOTES.md).";

// A list of "name: meaning" lines, for the tools' descriptions.
const meanings = (entries: Record<string, string>) =>
	Object.entries(entries)
		.map(([name, meaning]) => `${name} = ${meaning}`)
		.join("; ");

const rowSchema = z.record(z.string(), z.union([z.string(), z.number(), z.null()]));

// The filters list_orders and get_sales_summary share.
const filterInputs = {
	from: z.iso.date().optional().describe("Only orders on or after this date, as YYYY-MM-DD."),
	to: z.iso.date().optional().describe("Only orders on or before this date, as YYYY-MM-DD."),
	customer: z.string().trim().min(1).max(200).optional().describe("Only customers whose name contains this text."),
	product: z.string().trim().min(1).max(200).optional().describe("Only products whose name contains this text."),
};
interface FilterInput {
	from?: string | undefined;
	to?: string | undefined;
	customer?: string | undefined;
	product?: string | undefined;
}
const toFilters = (input: FilterInput): OrderFilters => ({
	from: input.from ?? null,
	to: input.to ?? null,
	customer: input.customer ?? null,
	product: input.product ?? null,
});
// One line of an order, in open_order_form and create_order.
const orderLine = z.object({
	product: z.string().trim().min(1).max(200).describe("The product's exact name, for example Basmati Rice 5kg."),
	quantity: z.number().int().min(1).max(MAX_QUANTITY).describe("How many units, a whole number from 1."),
});

// YYYY-MM-DD dates compare correctly as text.
const dateProblem = (input: FilterInput) =>
	input.from && input.to && input.from > input.to
		? `The range is backwards: from (${input.from}) is after to (${input.to}). Swap them and try again.`
		: undefined;

// The factory: it runs once for EVERY request and returns a brand-new server,
// built for the tenant context ("company card") of the user who sent that request. The data lives in D1
// and Neon, not here, so any copy of the Worker can answer any call.
function createServer(tenant: TenantContext): McpServer {
	const server = new McpServer({ name: "learn-mcp-step-10", version: "1.0.0" });

	// Every sales tool goes through this one door: fixed SQL, in a transaction that belongs
	// to this company, in the database the router picks for it. Both come from the tenant
	// context, never from anything the model sends, and no tool knows which database it is.
	const db = <T>(work: Parameters<typeof forTenant<T>>[1]) =>
		forTenant(tenantDatabase(env, tenant), work);

	registerWidgets(server);
	registerSkills(server, tenant, db);

	server.registerTool(
		"describe_schema",
		{
			title: "Describe the sales database",
			description:
				"Describe Stockroom's sales database: its five tables (customers, categories, products, orders, order_items), what a row of each means, their columns, primary and foreign keys and rules, and how many rows the user's company has in each. Use this when the user asks how the data is organized, what the schema or ER design is, or why it is designed this way. It returns no sales figures: use answer_business_question for those.",
			inputSchema: z.object({}),
			outputSchema: z.object({
				tables: z.array(
					z.object({
						name: z.string(),
						purpose: z.string(),
						rows_in_your_company: z.number(),
						columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
						keys_and_rules: z.array(z.string()),
					}),
				),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		},
		async () => {
			let tables;
			try {
				tables = await db((client) => describeSchema(client, tenant.orgId));
			} catch (error) {
				return databaseError(tenant, error);
			}
			const text = tables
				.map(
					(table) =>
						`${table.name} (${table.rows_in_your_company} rows): ${table.purpose}\n` +
						`  columns: ${table.columns.map((c) => `${c.name} ${c.type}`).join(", ")}\n` +
						`  ${table.keys_and_rules.join("\n  ")}`,
				)
				.join("\n\n");
			return { content: [{ type: "text", text }], structuredContent: { tables } };
		},
	);

	server.registerTool(
		"answer_business_question",
		{
			title: "Answer a sales question",
			description: `Answer a business question about the user's company's sales from the database. Pick the question that matches what the user asked: ${meanings(QUESTION_MEANINGS)}. Amounts are in the company's currency (see get_company_settings), and revenue uses the price on each order line (the price on the day of sale). It answers only these named questions; it can't run other queries, so if none fits, say so.`,
			inputSchema: z.object({
				question: z.enum(BUSINESS_QUESTIONS).describe("Which question to answer."),
				year: z
					.number()
					.int()
					.min(2000)
					.max(2100)
					.optional()
					.describe("Only count orders from this year, for example 2026. Leave it out for all years."),
				limit: z
					.number()
					.int()
					.min(1)
					.max(20)
					.default(5)
					.describe("How many rows for top_products, top_customers and slow_movers, from 1 to 20."),
			}),
			outputSchema: z.object({
				question: z.enum(BUSINESS_QUESTIONS),
				year: z.number().nullable(),
				rows: z.array(rowSchema),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		},
		async ({ question, year, limit }) => {
			let rows: Row[];
			try {
				rows = await db((client) => answerQuestion(client, tenant.orgId, question, year ?? null, limit));
			} catch (error) {
				return databaseError(tenant, error);
			}
			const empty = rows.length === 0 || (question === "average_order_value" && rows[0]?.orders === 0);
			const text = empty
				? question === "products_never_sold"
					? "Every product in the catalog has at least one sale."
					: `No sales found${year ? ` in ${year}` : ""}. ${year ? "Try another year, or leave the year out." : NO_DATA}`
				: `${question}${year ? ` (${year})` : ""}:\n${rowsAsText(rows)}`;
			return {
				content: [{ type: "text", text }],
				structuredContent: { question, year: year ?? null, rows },
			};
		},
	);

	server.registerTool(
		"compare_designs",
		{
			title: "Compare the old spreadsheet with the database",
			description: `Run the same question against Stockroom's old flat sales spreadsheet (staging.flat_sales, one row per order line with every detail repeated) and against the normalized tables, and report the differences and the anomalies the flat design causes. Use this when the user asks why the old spreadsheet gave wrong or contradictory answers, or why the database is designed in separate tables. Comparisons: ${meanings(COMPARISON_MEANINGS)}.`,
			inputSchema: z.object({
				comparison: z.enum(COMPARISONS).describe("Which question to run on both designs."),
			}),
			outputSchema: z.object({
				comparison: z.enum(COMPARISONS),
				flat_spreadsheet: z.array(rowSchema),
				normalized_tables: z.array(rowSchema),
				differences: z.array(z.string()),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		},
		async ({ comparison }) => {
			let result;
			try {
				result = await db((client) => compareDesigns(client, tenant.orgId, comparison));
			} catch (error) {
				return databaseError(tenant, error);
			}
			const text =
				result.flat_spreadsheet.length === 0 && result.normalized_tables.length === 0
					? NO_DATA
					: [
							`Old spreadsheet:\n${rowsAsText(result.flat_spreadsheet)}`,
							`Normalized tables:\n${rowsAsText(result.normalized_tables)}`,
							`Differences:\n${result.differences.map((d) => `- ${d}`).join("\n") || "- none for this question"}`,
						].join("\n\n");
			return { content: [{ type: "text", text }], structuredContent: { comparison, ...result } };
		},
	);

	// registerAppTool is registerTool plus a screen: _meta.ui.resourceUri says which one.
	registerAppTool(
		server,
		"list_orders",
		{
			title: "List orders",
			description:
				"Show the user's company's sales orders in Stockroom as a table on the screen, newest first, one page at a time, with each order's number, date, customer, items and total in the company's currency (see get_company_settings). Use it when the user wants to see or look up orders, optionally by date range, customer or product. If next_cursor is not null there are more orders: the user can turn the page in the table, so call again with the same filters and that cursor only if you need more yourself. Don't repeat the table's rows in your reply. For totals, trends and comparisons use get_sales_summary instead of adding up pages.",
			inputSchema: z.object({
				...filterInputs,
				limit: z.number().int().min(1).max(50).default(10).describe("Orders per page, from 1 to 50."),
				cursor: z.string().max(100).optional().describe("next_cursor from the previous page. Leave it out for the first page."),
			}),
			outputSchema: ordersPageSchema,
			annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
			_meta: { ui: { resourceUri: ORDERS_TABLE } },
		},
		async ({ limit, cursor, ...input }) => {
			const problem = dateProblem(input);
			if (problem) return toolError(problem);
			const after = cursor === undefined ? null : decodeCursor(cursor);
			if (after === undefined) {
				return toolError("That cursor is not valid. Use next_cursor exactly as the last page gave it, or leave it out to start from the first page.");
			}
			const filters = toFilters(input);
			let page;
			let currency;
			try {
				page = await db((client) => listOrders(client, tenant.orgId, filters, after, limit));
				({ currency } = await getSettings(env.SETTINGS, tenant, db));
			} catch (error) {
				return databaseError(tenant, error);
			}
			const lines = page.orders.map(
				(o) => `${o.order_no} | ${o.order_date} | ${o.customer} (${o.city}) | ${o.items.join("; ")} | total ${o.total}`,
			);
			const text = lines.length
				? `${lines.join("\n")}\n${page.next_cursor ? `More orders: call again with cursor ${page.next_cursor}` : "No more orders."}`
				: "No orders match. Try a wider date range or a shorter part of the name.";
			return { content: [{ type: "text", text }], structuredContent: { ...page, currency, filters: { ...filters }, limit } };
		},
	);

	registerAppTool(
		server,
		"get_sales_summary",
		{
			title: "Summarize sales",
			description:
				"Show the user's company's Stockroom sales as a chart on the screen, by month, product or customer: revenue in the company's currency, units sold, number of orders and the overall total. Use it for any question about totals, trends, comparisons or best sellers, such as \"how are sales going?\", optionally for a date range, a customer or a product. Months come newest first; products and customers come highest revenue first. Don't list the numbers again: say in one or two sentences what stands out, or follow a skill's own format if you are using one, such as monthly-sales-review. It shows no single orders: when the user wants to see orders themselves, use list_orders.",
			inputSchema: z.object({
				group_by: z.enum(SUMMARY_GROUPS).describe("What to total by."),
				...filterInputs,
				limit: z.number().int().min(1).max(50).default(12).describe("How many groups to return, from 1 to 50. The overall total always covers all of them."),
			}),
			outputSchema: salesSummarySchema,
			annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
			_meta: { ui: { resourceUri: SALES_CHART } },
		},
		async ({ group_by, limit, ...input }) => {
			const problem = dateProblem(input);
			if (problem) return toolError(problem);
			const filters = toFilters(input);
			let summary;
			let currency;
			try {
				summary = await db((client) => salesSummary(client, tenant.orgId, group_by, filters, limit));
				({ currency } = await getSettings(env.SETTINGS, tenant, db));
			} catch (error) {
				return databaseError(tenant, error);
			}
			const { rows, total, groups_not_shown } = summary;
			const text = rows.length
				? [
						...rows.map((r) => `${r.name}: ${r.orders} orders, ${r.units} units, revenue ${r.revenue}`),
						`Total: ${total.orders} orders, ${total.units} units, revenue ${total.revenue}`,
						...(groups_not_shown ? [`${groups_not_shown} more not shown: raise the limit to see them.`] : []),
					].join("\n")
				: "No sales match. Try a wider date range or a shorter part of the name.";
			return { content: [{ type: "text", text }], structuredContent: { group_by, ...summary, currency, filters: { ...filters } } };
		},
	);

	registerAppTool(
		server,
		"open_order_form",
		{
			title: "Open the order form",
			description:
				"Show a form on the screen where the user picks a customer, products and quantities and saves a new sales order. Use it when the user wants to enter or write an order, such as \"I want to add an order\", and has not given every detail. Pass along what they did say, and the form starts with it. It only opens the form and saves nothing: the user presses Save order there, so don't call create_order for the same request. When the user has already told you the customer, every product and every quantity, use create_order instead.",
			inputSchema: z.object({
				customer: z.string().trim().min(1).max(200).optional().describe("The customer's full name or email, if the user said it."),
				items: z.array(orderLine).max(MAX_ORDER_LINES).default([]).describe("The products the user already named. Leave it out if none."),
			}),
			outputSchema: orderFormSchema,
			annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
			_meta: { ui: { resourceUri: ORDER_FORM } },
		},
		async ({ customer, items }) => {
			let form;
			let currency;
			try {
				form = await db((client) => orderFormData(client, tenant.orgId, { customer: customer ?? null, items }));
				({ currency } = await getSettings(env.SETTINGS, tenant, db));
			} catch (error) {
				return databaseError(tenant, error);
			}
			if (form.customers.length === 0 || form.products.length === 0) return toolError(NO_DATA);
			const text = [
				"The order form is open. Nothing is saved until the user presses Save order in it.",
				...(form.prefill.not_found.length ? [`Not found in this company, so left out: ${form.prefill.not_found.join(", ")}.`] : []),
				"If the user sees no form, ask for the customer, products and quantities, then use create_order.",
				`Customers: ${form.customers.slice(0, 20).map((c) => c.name).join(", ")}${form.customers.length > 20 ? ", and more" : ""}.`,
				`Products: ${form.products.slice(0, 20).map((p) => p.name).join(", ")}${form.products.length > 20 ? ", and more" : ""}.`,
			].join("\n");
			return { content: [{ type: "text", text }], structuredContent: { ...form, currency } };
		},
	);

	server.registerTool(
		"create_order",
		{
			title: "Create an order",
			description:
				"Record a new sales order in Stockroom for an existing customer, dated today. Use it only when the user has told you the customer, the products and the quantities; if anything is missing use open_order_form, never guess. The database sets the order number and copies today's catalog prices, so don't send a price. Every call creates another order: don't call it twice for one request.",
			inputSchema: z.object({
				customer: z.string().trim().min(1).max(200).describe("The customer's full name or email, for example Bilal Store."),
				items: z.array(orderLine).min(1).max(MAX_ORDER_LINES).describe("The products ordered, each product once."),
			}),
			outputSchema: createdOrderSchema,
			// It writes, but only adds: nothing is changed or deleted. Calling it twice makes two orders.
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		},
		async (input) => {
			let created;
			try {
				created = await db((client) => createOrder(client, tenant.orgId, tenant.userId, input));
			} catch (error) {
				if (error instanceof OrderProblem) return toolError(`${error.message} ${NOTHING_SAVED}`);
				logDbError("create_order failed", tenant, error);
				// If the connection broke during COMMIT, we can't know. Say so, or a retry makes a duplicate.
				return toolError(
					"The order may not have been saved. Before trying again, use list_orders for this customer and check whether today's order is there.",
				);
			}
			const text = [
				`Saved order ${created.order_no} for ${created.customer}, dated ${created.order_date}:`,
				...created.items.map((i) => `- ${i.quantity} x ${i.product} @ ${i.unit_price} = ${i.line_total}`),
				`Total: ${created.total}`,
			].join("\n");
			return { content: [{ type: "text", text }], structuredContent: { ...created } };
		},
	);

	server.registerTool(
		"search_sales_policy",
		{
			title: "Search the company's sales policies",
			description:
				`Find the rules in the user's own company's Stockroom policies (discounts, returns, credit terms and so on) that are closest in meaning to a question. Use it for every question about what is allowed, required or promised, such as "can I give a new customer 15% off?", and never answer one from memory. It returns up to ${MAX_PASSAGES} rules, each with its document and line: cite both for every rule you use, for example (returns.md, line 4). A rule can be close and still not answer the question, so read it before you use it. If abstained is true, tell the user that their company's policies don't cover this and suggest asking a manager; don't guess. For products use find_products, and for sales figures answer_business_question.`,
			inputSchema: z.object({
				question: z
					.string()
					.trim()
					.min(3)
					.max(500)
					.describe("One question, in English. If the user wrote in another language, translate it first: the policies are in English, and other languages match badly."),
			}),
			outputSchema: z.object({
				abstained: z.boolean(),
				message: z.string(),
				passages: z.array(z.object({ document: z.string(), line: z.number(), text: z.string(), similarity: z.number() })),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		},
		async ({ question }) => {
			let found;
			try {
				// First the model, then the database, so no transaction waits for the model.
				const [vector] = await embed(embedder, [question]);
				found = await db((client) => searchPolicies(client, tenant.orgId, vector!, embedder));
			} catch (error) {
				return searchError(tenant, "search_sales_policy failed", error);
			}
			const { searched, matches: passages } = found;
			const message = passages.length
				? "Answer only from these rules, and cite the document and line of each one you use."
				: searched
					? "No rule is close enough to this question. Tell the user that the company's policies don't cover it, and suggest asking a manager. Don't answer from memory."
					: "This company has no policy documents yet. Tell the user so; an admin can add one with add_policy_document. Don't answer from memory.";
			const lines = passages.map((p) => `- ${p.text} (${p.document}, line ${p.line}, similarity ${p.similarity})`);
			return {
				content: [{ type: "text", text: [message, ...lines].join("\n") }],
				structuredContent: { abstained: passages.length === 0, message, passages },
			};
		},
	);

	server.registerTool(
		"find_products",
		{
			title: "Find products by what they are for",
			description:
				`Find products in the user's Stockroom catalog by meaning, from their descriptions, when the user says what they need and not a product's name, such as "something to make roti with". Returns up to ${MAX_PRODUCTS} products, closest first, with category, description and today's catalog price. Name only products it returns, by their exact name. If abstained is true, tell the user the catalog has nothing for this. It holds no stock levels. To see orders of a product whose name you know, use list_orders.`,
			inputSchema: z.object({
				need: z
					.string()
					.trim()
					.min(3)
					.max(300)
					.describe("What the product is for, in English. If the user wrote in another language, translate it first."),
			}),
			outputSchema: z.object({
				abstained: z.boolean(),
				message: z.string(),
				products: z.array(
					z.object({ name: z.string(), category: z.string(), description: z.string(), list_price: z.number(), similarity: z.number() }),
				),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		},
		async ({ need }) => {
			let found;
			try {
				const [vector] = await embed(embedder, [need]);
				found = await db((client) => searchProducts(client, tenant.orgId, vector!, embedder));
			} catch (error) {
				return searchError(tenant, "find_products failed", error);
			}
			const { searched, matches: products } = found;
			const message = products.length
				? "The closest products, best match first. Leave out any that don't fit what the user asked for."
				: searched
					? "No product is close enough. Tell the user that the catalog has nothing for this, and don't suggest one that isn't listed."
					: "This company has no products that can be searched yet. Tell the user so.";
			const lines = products.map((p) => `- ${p.name} (${p.category}, ${p.list_price}): ${p.description} (similarity ${p.similarity})`);
			return {
				content: [{ type: "text", text: [message, ...lines].join("\n") }],
				structuredContent: { abstained: products.length === 0, message, products },
			};
		},
	);

	server.registerTool(
		"add_policy_document",
		{
			title: "Add or replace a policy document",
			description:
				"Save a policy document for the user's Stockroom company, so that search_sales_policy can find its rules. Only company admins may use this. A document with the same name is replaced completely, and the old version can't be brought back: tell the user that and get their yes first. Send the user's own wording, in English, and never add or change a rule yourself. Write a # heading with the topic, then one rule per numbered line.",
			inputSchema: z.object({
				document: z
					.string()
					.max(80)
					.regex(/^[a-z0-9]+(-[a-z0-9]+)*\.md$/, "Use a name like returns.md or credit-terms.md: small letters, numbers and dashes, ending in .md.")
					.describe("The document's name, which appears in citations, for example returns.md."),
				text: z
					.string()
					.min(1)
					.max(MAX_TEXT, `The document is too large: the limit is ${MAX_TEXT} characters. Split it into two documents.`)
					.describe("The whole document: a # heading, then rules that each start on a new line with a number and a dot."),
			}),
			outputSchema: z.object({
				document: z.string(),
				title: z.string(),
				replaced: z.boolean(),
				rules: z.array(z.object({ line: z.number(), text: z.string() })),
			}),
			// It replaces the version before it. The same call twice changes nothing more.
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
		},
		async ({ document: name, text }) => {
			const refused = adminsOnly(tenant, "add policy documents");
			if (refused) return refused;
			let policy: PolicyDocument;
			let vectors: number[][];
			try {
				policy = splitPolicy(name, text);
				vectors = await embedDocument(embedder, policy);
			} catch (error) {
				if (error instanceof PolicyProblem) return toolError(`${error.message} Nothing was saved.`);
				logDbError("add_policy_document: embedding failed", tenant, error);
				return toolError("The document could not be prepared for search right now. Nothing was saved. Try again in a moment.");
			}
			try {
				const { replaced } = await db((client) => saveDocument(client, tenant.orgId, tenant.userId, policy, vectors, embedder.model));
				const rules = policy.passages.map(({ line, content }) => ({ line, text: content }));
				const lines = rules.map((rule) => `- line ${rule.line}: ${rule.text}`);
				return {
					content: [{ type: "text", text: [`${replaced ? "Replaced" : "Added"} ${name} with ${rules.length} rules:`, ...lines].join("\n") }],
					structuredContent: { document: name, title: policy.title, replaced, rules },
				};
			} catch (error) {
				logDbError("add_policy_document failed", tenant, error);
				return toolError("The document may not have been saved. Use search_sales_policy to check before trying again; sending the same document again is safe.");
			}
		},
	);

	server.registerTool(
		"list_company_members",
		{
			title: "List company members",
			description:
				"List the people in the user's Stockroom company, with each person's role (admin or member). Only company admins may use this. Use it when the user asks who is in their company or team.",
			inputSchema: z.object({}),
			outputSchema: z.object({
				members: z.array(
					z.object({ name: z.string(), email: z.string(), role: z.string() }),
				),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		},
		async () => {
			const refused = adminsOnly(tenant, "list company members");
			if (refused) return refused;
			const { results } = await env.AUTH_DB.prepare(
				`SELECT u.name AS name, u.email AS email, m.role AS role
				 FROM member m JOIN user u ON u.id = m.userId
				 WHERE m.organizationId = ?1
				 ORDER BY u.name
				 LIMIT 100`,
			)
				.bind(tenant.orgId)
				.all<{ name: string; email: string; role: string }>();
			const lines = results.map((m) => `- ${m.name} <${m.email}> (${m.role})`);
			return {
				content: [{ type: "text", text: lines.join("\n") || "No members found." }],
				structuredContent: { members: results },
			};
		},
	);

	server.registerTool(
		"list_my_companies",
		{
			title: "List my companies",
			description:
				"List the Stockroom companies the user belongs to, with their role in each, and which one this connection works in. Use it when the user asks which company they are in, or wants to work in another one. No tool can change the company: the user disconnects this app, connects it again and picks the other company.",
			inputSchema: z.object({}),
			outputSchema: z.object({
				companies: z.array(z.object({ name: z.string(), role: z.string(), current: z.boolean() })),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		},
		async () => {
			const companies = (await companiesOf(env.AUTH_DB, tenant.userId)).map(({ id, name, role }) => ({
				name,
				role,
				current: id === tenant.orgId,
			}));
			const lines = companies.map((c) => `- ${c.name} (${c.role})${c.current ? ", this connection" : ""}`);
			const text = `${lines.join("\n")}\nTo work in another company, disconnect this app, connect it again and choose that company.`;
			return { content: [{ type: "text", text }], structuredContent: { companies } };
		},
	);

	server.registerTool(
		"get_company_settings",
		{
			title: "Get company settings",
			description:
				"Get the settings of the user's Stockroom company: the currency its amounts are in, the month its fiscal year starts, and the order total from which a sale counts as large. Use it when the user asks about these settings, or before you name a currency or a fiscal year.",
			inputSchema: z.object({}),
			outputSchema: settingsSchema,
			annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		},
		async () => {
			try {
				const settings = await getSettings(env.SETTINGS, tenant, db);
				return { content: [{ type: "text", text: settingsAsText(settings) }], structuredContent: settings };
			} catch (error) {
				return databaseError(tenant, error);
			}
		},
	);

	server.registerTool(
		"update_company_settings",
		{
			title: "Update company settings",
			description:
				"Change the settings of the user's Stockroom company, for everyone in it. Only company admins may use this. Send only the settings the user asked to change; the others stay as they are. Changing the currency changes the label only: no amount is converted, so tell the user that.",
			inputSchema: z.object({
				currency: z.enum(CURRENCIES).optional().describe("The currency the company's amounts are in, for example PKR."),
				fiscal_year_start_month: z.number().int().min(1).max(12).optional().describe("The month the fiscal year starts, from 1 (January) to 12. July is 7."),
				sales_threshold: z
					.number()
					.min(0)
					.max(1_000_000_000)
					.nullable()
					.optional()
					.describe("An order of this total or more counts as a large sale. Send null to clear it."),
			}),
			outputSchema: settingsSchema,
			// It replaces the old values, so it isn't only adding. The same call twice changes nothing more.
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
		},
		async (change) => {
			const refused = adminsOnly(tenant, "change company settings");
			if (refused) return refused;
			if (Object.values(change).every((value) => value === undefined)) {
				return toolError("Nothing to change. Send at least one of currency, fiscal_year_start_month or sales_threshold.");
			}
			try {
				const settings = await updateSettings(env.SETTINGS, tenant, db, change);
				return { content: [{ type: "text", text: `Saved.\n${settingsAsText(settings)}` }], structuredContent: settings };
			} catch (error) {
				logDbError("update_company_settings failed", tenant, error);
				return toolError("The settings may not have been saved. Use get_company_settings to check before trying again.");
			}
		},
	);

	server.registerTool(
		"update_company_playbook",
		{
			title: "Update the company playbook",
			description:
				`Save the user's Stockroom company's own monthly sales target, product terms and sign-off steps. Everyone in the company then gets them in the company-playbook skill. Only company admins may use this. Send only the parts the user asked to change; the others stay. A list you send replaces the whole old list, so include the lines to keep, and get the user's yes before you replace one. Use the user's own wording, up to ${MAX_LINES} lines of ${MAX_LINE} characters each, and never add a line yourself. Rules about discounts, returns and credit belong in a policy document: use add_policy_document for those.`,
			inputSchema: playbookInput,
			outputSchema: playbookSchema,
			// It replaces the old lines, so it isn't only adding. The same call twice changes nothing more.
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
		},
		async (change) => {
			const refused = adminsOnly(tenant, "change the company playbook");
			if (refused) return refused;
			if (Object.values(change).every((value) => value === undefined)) {
				return toolError("Nothing to change. Send at least one of monthly_sales_target, product_terms or sign_off_steps.");
			}
			try {
				const playbook = await updatePlaybook(tenant, db, change);
				const lines = (list: string[]) => (list.length ? list.map((line) => `\n- ${line}`).join("") : " none");
				const text = [
					"Saved. AI apps see a new version of the company-playbook skill, and may ask each user to approve it again.",
					`Monthly sales target: ${playbook.monthly_sales_target === null ? "not set" : `${playbook.monthly_sales_target} ${playbook.currency}`}`,
					`Product terms:${lines(playbook.product_terms)}`,
					`Sign-off steps:${lines(playbook.sign_off_steps)}`,
				].join("\n");
				return { content: [{ type: "text", text }], structuredContent: playbook };
			} catch (error) {
				logDbError("update_company_playbook failed", tenant, error);
				return toolError("The playbook may not have been saved. Sending the same change again is safe.");
			}
		},
	);

	server.registerTool(
		"invite_member",
		{
			title: "Invite someone to the company",
			description:
				"Invite a person to the user's Stockroom company by email. Only company admins may use this. Make sure the user gave you the exact email and wants this person to see the company's data; ask which role if they didn't say. No email is sent: give the user the link in the answer to pass on. The person signs in there with that same email and accepts.",
			inputSchema: z.object({
				email: z.email().max(254).describe("The person's email address, exactly as the user gave it."),
				role: z.enum(ROLES).default("member").describe("member can use the sales tools. admin can also change settings and members."),
			}),
			outputSchema: z.object({ email: z.string(), role: z.enum(ROLES), accept_at: z.string(), expires_at: z.string() }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async ({ email, role }) => {
			const refused = adminsOnly(tenant, "invite people");
			if (refused) return refused;
			try {
				const { expiresAt } = await inviteMember(auth, tenant, { email, role });
				const invitation = {
					email: email.toLowerCase(),
					role,
					accept_at: `${env.BETTER_AUTH_URL}/invitations`,
					expires_at: expiresAt.toISOString(),
				};
				const text = `Invited ${invitation.email} as ${role}, until ${invitation.expires_at}. No email was sent. Ask them to open ${invitation.accept_at}, sign in with that email and accept.`;
				return { content: [{ type: "text", text }], structuredContent: invitation };
			} catch (error) {
				return memberError(tenant, "invite_member failed", error);
			}
		},
	);

	server.registerTool(
		"remove_member",
		{
			title: "Remove someone from the company",
			description:
				"Remove a person from the user's Stockroom company, or cancel an invitation they haven't accepted. Only company admins may use this. They lose access on their very next call, and need a new invitation to come back. Confirm the exact email with the user first. If you don't know it, use list_company_members.",
			inputSchema: z.object({
				email: z.email().max(254).describe("The email of the person to remove."),
			}),
			outputSchema: z.object({ email: z.string(), result: z.enum(["member_removed", "invitation_canceled"]) }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
		},
		async ({ email }) => {
			const refused = adminsOnly(tenant, "remove people");
			if (refused) return refused;
			try {
				const { wasMember } = await removeMember(auth, tenant, { email });
				const address = email.toLowerCase();
				return {
					content: [
						{
							type: "text",
							text: wasMember
								? `Removed ${address}. They have no access to this company from their next call on.`
								: `Canceled the invitation for ${address}.`,
						},
					],
					structuredContent: { email: address, result: wasMember ? ("member_removed" as const) : ("invitation_canceled" as const) },
				};
			} catch (error) {
				return memberError(tenant, "remove_member failed", error);
			}
		},
	);

	return server;
}

// The embedding model or the database didn't answer. That is not the same as "not covered".
function searchError(tenant: TenantContext, where: string, error: unknown) {
	logDbError(where, tenant, error);
	return toolError(
		"The search is not available right now. Try again in a moment. If it keeps failing, tell the user the search is down; don't answer from memory, and don't say it isn't covered.",
	);
}

function memberError(tenant: TenantContext, where: string, error: unknown) {
	if (error instanceof MemberProblem) return toolError(`${error.message} Nothing was changed.`);
	logDbError(where, tenant, error);
	return toolError("That may not have been saved. Use list_company_members to check before trying again.");
}

// The handler: created once, when the Worker starts. It holds no request data,
// and it answers only at /mcp, its default route. For each request it builds a server for the tenant the guard below attached.
const handler = createMcpHandler(({ authInfo }) => {
	const tenant = authInfo?.extra?.tenant as TenantContext | undefined;
	// The guard always attaches one; without it, refuse rather than serve anyone's data.
	if (!tenant) throw new Error("No verified tenant for this request.");
	return createServer(tenant);
});

// Makes the embeddings. Holds no request data either.
const embedder = workerEmbedder(env);

// The sign-in server, also created once. It keeps nothing about a request in
// memory: users, sessions and clients are all read from D1 on each request.
const auth = createAuth({
	database: env.AUTH_DB,
	baseURL: env.BETTER_AUTH_URL,
	secret: env.BETTER_AUTH_SECRET,
});

// The guard in front of /mcp. requireMcpAuth checks the token's signature against
// our own keys, its expiry, its issuer, and that its audience is THIS /mcp. With no
// token, or a bad one, it answers 401 with a WWW-Authenticate header that points the
// client to /.well-known/oauth-protected-resource, which starts the sign-in.
const guardedMcp = requireMcpAuth(
	auth,
	async (request, claims) => {
		let result: TenantResult;
		try {
			result = await resolveTenant(env, claims);
		} catch (error) {
			// Without the membership and the tenants list we can't know whose data this is: stop.
			logDbError("tenant lookup failed", { orgId: String(claims.org_id), userId: String(claims.sub) }, error);
			return Response.json(
				{
					jsonrpc: "2.0",
					id: null,
					error: { code: -32000, message: "Your company could not be looked up right now. Try again in a moment." },
				},
				{ status: 503 },
			);
		}
		if (!result.ok) {
			// Signed in, but not (or no longer) a member of the company in the token.
			return Response.json(
				{
					jsonrpc: "2.0",
					id: null,
					error: {
						code: -32003,
						message:
							result.reason === "not_a_member"
								? "Forbidden: you are no longer a member of this company. Reconnect to choose another."
								: "Forbidden: this token has no company. Disconnect and connect again.",
					},
				},
				{ status: 403 },
			);
		}
		return handler.fetch(request, {
			authInfo: {
				token: request.headers.get("authorization")?.slice("Bearer ".length) ?? "",
				clientId: String(claims.azp ?? claims.client_id ?? ""),
				scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
				...(claims.exp !== undefined && { expiresAt: claims.exp }),
				resource: new URL(`${env.BETTER_AUTH_URL}/mcp`),
				extra: { tenant: result.tenant },
			},
		});
	},
	{
		resource: `${env.BETTER_AUTH_URL}/mcp`,
		issuer: `${env.BETTER_AUTH_URL}/api/auth`,
	},
);

// The pages that depend on who is signed in to this site (the browser's session cookie).
async function signedInPage(request: Request, pathname: string): Promise<Response> {
	const session = await auth.api.getSession({ headers: request.headers });
	if (!session) {
		// Keep the signed OAuth query, so the sign-in that brought them here carries on.
		const query = pathname === "/invitations" ? "?next=invitations" : new URL(request.url).search;
		return new Response(null, { status: 302, headers: { location: `/login${query}` } });
	}
	const { user } = session;
	if (pathname === "/invitations") {
		return invitationsPage(user.email, user.emailVerified ? await invitationsFor(env.AUTH_DB, user.email) : undefined);
	}
	const companies = await companiesOf(env.AUTH_DB, user.id);
	if (pathname === "/choose-company") return chooseCompanyPage(companies);
	const active = (session.session as { activeOrganizationId?: string | null }).activeOrganizationId;
	return consentPage(companies.find(({ id }) => id === active) ?? (companies.length === 1 ? companies[0] : undefined));
}

const SIGNED_IN_PAGES = ["/choose-company", "/consent", "/invitations"];

export default {
	fetch(request) {
		const { pathname } = new URL(request.url);

		// Better Auth: sign-up, sign-in, the OAuth endpoints and the JWKS keys,
		// plus the /.well-known discovery documents clients read after a 401.
		if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
			return auth.handler(request);
		}
		if (pathname === "/login" && request.method === "GET") return loginPage();
		if (SIGNED_IN_PAGES.includes(pathname) && request.method === "GET") return signedInPage(request, pathname);
		if (pathname === "/mcp") return guardedMcp(request);

		return new Response("Not Found", { status: 404 });
	},
} satisfies ExportedHandler<Env>;
