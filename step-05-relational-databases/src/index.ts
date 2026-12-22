import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { createAuth } from "./auth.ts";
import { type Identity, resolveIdentity } from "./identity.ts";
import { withDb } from "./db.ts";
import { consentPage, loginPage } from "./pages.ts";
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

// An error the model can act on: what went wrong, then what to do next.
function toolError(text: string) {
	return { isError: true, content: [{ type: "text" as const, text }] };
}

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
function databaseError(error: unknown) {
	console.error("sales query failed:", error);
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

// The factory: it runs once for EVERY request and returns a brand-new server,
// built for the one signed-in user who sent that request. The data lives in D1
// and Neon, not here, so any copy of the Worker can answer any call.
function createServer(identity: Identity): McpServer {
	const server = new McpServer({ name: "learn-mcp-step-05", version: "1.0.0" });

	// Every sales tool reads with fixed SQL, scoped to this company. The company comes
	// from the verified token (identity.orgId), never from anything the model sends.
	const db = <T>(work: Parameters<typeof withDb<T>>[1]) => withDb(env.DATABASE_URL, work);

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
				tables = await db((client) => describeSchema(client, identity.orgId));
			} catch (error) {
				return databaseError(error);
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
			description: `Answer a business question about the user's company's sales from the database. Pick the question that matches what the user asked: ${meanings(QUESTION_MEANINGS)}. Amounts are in Pakistani rupees, and revenue uses the price on each order line (the price on the day of sale). It answers only these named questions; it can't run other queries, so if none fits, say so.`,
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
				rows = await db((client) => answerQuestion(client, identity.orgId, question, year ?? null, limit));
			} catch (error) {
				return databaseError(error);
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
				result = await db((client) => compareDesigns(client, identity.orgId, comparison));
			} catch (error) {
				return databaseError(error);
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
			// Checked here, on every call: hiding a tool from a list would not stop a direct call.
			if (identity.role !== "admin") {
				return toolError(
					"Forbidden (403): only company admins can list company members. Your role is member. Ask an admin of your company if you need this list.",
				);
			}
			const { results } = await env.AUTH_DB.prepare(
				`SELECT u.name AS name, u.email AS email, m.role AS role
				 FROM member m JOIN user u ON u.id = m.userId
				 WHERE m.organizationId = ?1
				 ORDER BY u.name
				 LIMIT 100`,
			)
				.bind(identity.orgId)
				.all<{ name: string; email: string; role: string }>();
			const lines = results.map((m) => `- ${m.name} <${m.email}> (${m.role})`);
			return {
				content: [{ type: "text", text: lines.join("\n") || "No members found." }],
				structuredContent: { members: results },
			};
		},
	);

	return server;
}

// The handler: created once, when the Worker starts. It holds no request data,
// and it answers only at /mcp, its default route. For each request it builds a server for the identity the guard below attached.
const handler = createMcpHandler(({ authInfo }) => {
	const identity = authInfo?.extra?.identity as Identity | undefined;
	// The guard always attaches one; without it, refuse rather than serve anyone's data.
	if (!identity) throw new Error("No verified identity for this request.");
	return createServer(identity);
});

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
		const result = await resolveIdentity(env.AUTH_DB, claims);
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
				extra: { identity: result.identity },
			},
		});
	},
	{
		resource: `${env.BETTER_AUTH_URL}/mcp`,
		issuer: `${env.BETTER_AUTH_URL}/api/auth`,
	},
);

export default {
	fetch(request) {
		const { pathname } = new URL(request.url);

		// Better Auth: sign-up, sign-in, the OAuth endpoints and the JWKS keys,
		// plus the /.well-known discovery documents clients read after a 401.
		if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
			return auth.handler(request);
		}
		if (pathname === "/login" && request.method === "GET") return loginPage();
		if (pathname === "/consent" && request.method === "GET") return consentPage();
		if (pathname === "/mcp") return guardedMcp(request);

		return new Response("Not Found", { status: 404 });
	},
} satisfies ExportedHandler<Env>;
