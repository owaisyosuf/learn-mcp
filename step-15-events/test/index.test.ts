// The MCP server itself: which tools it offers and how they are labelled.
import { env, exports } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { BASE, connectTestUser, type TestUser } from "./auth-helpers.ts";

let user: TestUser;
beforeAll(async () => {
	user = await connectTestUser("owner@example.com");
});

const PROTOCOL_VERSION = "2026-07-28";

async function send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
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
						"io.modelcontextprotocol/clientCapabilities": {},
					},
				},
			}),
		}),
	);
	const body = await response.text();
	expect(response.status, body).toBe(200);
	return JSON.parse(body.match(/^data: (.+)$/m)?.[1] ?? body);
}

const toolListSchema = z.object({
	result: z.object({
		tools: z.array(
			z.object({
				name: z.string(),
				annotations: z.record(z.string(), z.unknown()).optional(),
				outputSchema: z.unknown().optional(),
			}),
		),
	}),
});

// The call reads the tenants list in Neon first, so it needs the test database.
it.skipIf(env.OWNER_DATABASE_URL === "")("offers the sales tools and labels which ones write", async () => {
	const { tools } = toolListSchema.parse(await send("tools/list")).result;
	const labels = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]));

	// destructiveHint marks the ones that replace or remove something. The other writers only add.
	const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
	expect(labels).toEqual({
		describe_schema: readOnly,
		answer_business_question: readOnly,
		compare_designs: readOnly,
		list_orders: readOnly,
		get_sales_summary: readOnly,
		open_order_form: readOnly,
		create_order: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		bulk_import_orders: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		get_import_status: readOnly,
		generate_sales_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		start_sales_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		get_report_status: readOnly,
		approve_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		add_to_draft: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
		view_draft: readOnly,
		clear_draft: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
		submit_draft: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		list_recent_events: readOnly,
		search_sales_policy: readOnly,
		find_products: readOnly,
		add_policy_document: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
		list_company_members: readOnly,
		list_my_companies: readOnly,
		get_company_settings: readOnly,
		update_company_settings: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
		update_company_playbook: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
		invite_member: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		remove_member: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
	});
	expect(tools.every((tool) => tool.outputSchema !== undefined)).toBe(true);
});

it("answers 404 away from /mcp and the sign-in routes", async () => {
	const response = await exports.default.fetch(new Request(`${BASE}/notes`));
	expect(response.status).toBe(404);
});
