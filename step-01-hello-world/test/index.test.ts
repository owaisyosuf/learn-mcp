import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { z } from "zod";

const PROTOCOL_VERSION = "2026-07-28";

// Only the parts of the JSON-RPC reply that these tests check.
const replySchema = z.object({
	id: z.number(),
	result: z.object({
		isError: z.boolean().optional(),
		content: z.array(z.object({ type: z.string(), text: z.string() })),
		structuredContent: z.record(z.string(), z.unknown()).optional(),
	}),
});

async function callTool(id: number, name: string, args: Record<string, unknown>) {
	const response = await exports.default.fetch("https://example.com/mcp", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"mcp-protocol-version": PROTOCOL_VERSION,
			"mcp-method": "tools/call",
			"mcp-name": name,
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id,
			method: "tools/call",
			params: {
				name,
				arguments: args,
				// There is no handshake: every request says who is calling.
				_meta: {
					"io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
					"io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
					"io.modelcontextprotocol/clientCapabilities": {},
				},
			},
		}),
	});
	const body = await response.text();
	expect(response.status, body).toBe(200);
	// The server may answer with plain JSON or with one server-sent event.
	const data = body.match(/^data: (.+)$/m)?.[1] ?? body;
	return replySchema.parse(JSON.parse(data));
}

it("keeps 20 concurrent greet calls separate", async () => {
	const names = Array.from({ length: 20 }, (_, i) => `Person-${i}`);
	const replies = await Promise.all(names.map((name, i) => callTool(i, "greet", { name })));

	replies.forEach((reply, i) => {
		expect(reply.id).toBe(i);
		expect(reply.result.structuredContent?.greeting).toContain(`Hello, ${names[i]}!`);
	});
});

it("returns the time in the requested timezone", async () => {
	const reply = await callTool(1, "get_time", { timezone: "Asia/Karachi" });
	expect(reply.result.isError).toBeFalsy();
	expect(reply.result.structuredContent?.timezone).toBe("Asia/Karachi");
});

it("explains how to fix an unknown timezone", async () => {
	const reply = await callTool(2, "get_time", { timezone: "Mars/Base" });
	expect(reply.result.isError).toBe(true);
	expect(reply.result.content[0]?.text).toContain("Asia/Karachi");
});
