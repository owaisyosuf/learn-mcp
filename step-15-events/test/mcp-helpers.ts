// Shared by the tool tests: calling a tool through /mcp as a signed-in user, and tidying up.
import { env, exports } from "cloudflare:workers";
import { withDb } from "../src/db.ts";
import { embed, testEmbedder } from "../src/embeddings.ts";
import { productsToEmbed, saveProductEmbeddings } from "../src/policies.ts";
import { BASE, type TestUser } from "./auth-helpers.ts";

const PROTOCOL_VERSION = "2026-07-28";

export interface ToolReply {
	result?: { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown> };
	error?: { message: string };
}

// capabilities: what the app says it can do, such as Tasks. Most tests play an app that says nothing.
export async function send(user: TestUser, method: string, params: Record<string, unknown>, capabilities: Record<string, unknown> = {}): Promise<unknown> {
	const response = await exports.default.fetch(
		new Request(`${BASE}/mcp`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${user.token}`,
				host: new URL(BASE).host,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				"mcp-protocol-version": PROTOCOL_VERSION,
				"mcp-method": method,
				...(typeof params.name === "string" && { "mcp-name": params.name }),
				...(typeof params.taskId === "string" && { "mcp-name": params.taskId }),
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method,
				params: {
					...params,
					_meta: {
						"io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
						"io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
						"io.modelcontextprotocol/clientCapabilities": capabilities,
					},
				},
			}),
		}),
	);
	const body = await response.text();
	return JSON.parse(body.match(/^data: (.+)$/m)?.[1] ?? body);
}

export const call = (user: TestUser, name: string, args: Record<string, unknown> = {}) =>
	send(user, "tools/call", { name, arguments: args }) as Promise<ToolReply>;

export async function toolNames(user: TestUser): Promise<string[]> {
	const reply = (await send(user, "tools/list", {})) as { result: { tools: { name: string }[] } };
	return reply.result.tools.map((tool) => tool.name);
}

// Every tool with the names of all its inputs, the ones inside lists and objects too.
export async function toolInputs(user: TestUser): Promise<{ name: string; inputs: string[] }[]> {
	const reply = (await send(user, "tools/list", {})) as { result: { tools: { name: string; inputSchema: unknown }[] } };
	const names = (schema: unknown): string[] => {
		if (typeof schema !== "object" || schema === null) return [];
		const own = "properties" in schema ? Object.keys(schema.properties as object) : [];
		return [...own, ...Object.values(schema).flatMap(names)];
	};
	return reply.result.tools.map((tool) => ({ name: tool.name, inputs: names(tool.inputSchema) }));
}

export const rowsOf = (reply: ToolReply) => reply.result?.structuredContent?.rows as Record<string, unknown>[];
export const textOf = (reply: ToolReply) => reply.result?.content[0]?.text ?? "";

export async function removeCompanies(orgIds: string[], owner = env.OWNER_DATABASE_URL): Promise<void> {
	await withDb(owner, async (db) => {
		for (const table of ["policy_passages", "policy_documents", "events", "order_items", "orders", "import_failures", "imports", "sales_reports", "products", "customers", "categories", "staging.flat_sales", "tenants", "company_settings", "company_playbook"]) {
			await db.query(`DELETE FROM ${table} WHERE org_id = ANY($1)`, [orgIds]);
		}
	});
}

// Gives a seeded company's products their (test) embeddings, as `npm run embed` does.
export async function embedProducts(orgId: string, owner = env.OWNER_DATABASE_URL): Promise<void> {
	await withDb(owner, async (db) => {
		const products = await productsToEmbed(db, orgId, testEmbedder.model);
		const vectors = await embed(testEmbedder, products.map((product) => product.text));
		await saveProductEmbeddings(db, orgId, products, vectors, testEmbedder.model);
	});
}

// Renames everything in a seeded company, so any of its rows showing up in somebody
// else's answer is recognised by the word SECRET. Its amounts change too.
export async function markAsSecret(orgId: string, owner = env.OWNER_DATABASE_URL): Promise<void> {
	await withDb(owner, async (db) => {
		for (const sql of [
			"UPDATE categories SET name = 'SECRET ' || name WHERE org_id = $1",
			"UPDATE customers SET name = 'SECRET ' || name, email = 'secret.' || email, city = 'SECRET ' || city WHERE org_id = $1",
			"UPDATE products SET name = 'SECRET ' || name, list_price = list_price + 7, description = 'SECRET ' || description WHERE org_id = $1",
			"UPDATE orders SET order_no = 'SECRET-' || order_no WHERE org_id = $1",
			"UPDATE order_items SET unit_price = unit_price + 7 WHERE org_id = $1",
			`UPDATE staging.flat_sales SET customer_name = 'SECRET ' || customer_name, customer_city = 'SECRET ' || customer_city,
			 product_name = 'SECRET ' || product_name, category = 'SECRET ' || category WHERE org_id = $1`,
			"UPDATE policy_documents SET name = 'SECRET ' || name, title = 'SECRET ' || title WHERE org_id = $1",
			"UPDATE policy_passages SET content = 'SECRET ' || content WHERE org_id = $1",
		]) {
			await db.query(sql, [orgId]);
		}
	});
}
