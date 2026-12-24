// Shared by the tool tests: calling a tool through /mcp as a signed-in user, and tidying up.
import { env, exports } from "cloudflare:workers";
import { withDb } from "../src/db.ts";
import { BASE, type TestUser } from "./auth-helpers.ts";

const PROTOCOL_VERSION = "2026-07-28";

export interface ToolReply {
	result?: { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown> };
	error?: { message: string };
}

export async function call(user: TestUser, name: string, args: Record<string, unknown> = {}): Promise<ToolReply> {
	const response = await exports.default.fetch(
		new Request(`${BASE}/mcp`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${user.token}`,
				host: new URL(BASE).host,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				"mcp-protocol-version": PROTOCOL_VERSION,
				"mcp-method": "tools/call",
				"mcp-name": name,
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name,
					arguments: args,
					_meta: {
						"io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
						"io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
						"io.modelcontextprotocol/clientCapabilities": {},
					},
				},
			}),
		}),
	);
	const body = await response.text();
	return JSON.parse(body.match(/^data: (.+)$/m)?.[1] ?? body) as ToolReply;
}

export const rowsOf = (reply: ToolReply) => reply.result?.structuredContent?.rows as Record<string, unknown>[];
export const textOf = (reply: ToolReply) => reply.result?.content[0]?.text ?? "";

export async function removeCompanies(orgIds: string[]): Promise<void> {
	await withDb(env.OWNER_DATABASE_URL, async (db) => {
		for (const table of ["order_items", "orders", "products", "customers", "categories", "staging.flat_sales"]) {
			await db.query(`DELETE FROM ${table} WHERE org_id = ANY($1)`, [orgIds]);
		}
	});
}
