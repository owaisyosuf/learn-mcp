// ChatGPT may still greet the server the older way, with initialize. It must find the events there too.
import { env, exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { BASE, connectTestUser } from "./auth-helpers.ts";

it.skipIf(env.OWNER_DATABASE_URL === "")("an app that starts with initialize sees the events as well", async () => {
	const user = await connectTestUser("initialize.events@example.com");
	const ask = async (method: string, params: Record<string, unknown>) => {
		const response = await exports.default.fetch(
			new Request(`${BASE}/mcp`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${user.token}`, host: new URL(BASE).host, "content-type": "application/json", accept: "application/json, text/event-stream",
					...(method !== "initialize" && { "mcp-protocol-version": "2025-06-18" }),
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
			}),
		);
		const body = await response.text();
		return JSON.parse(body.match(/^data: (.+)$/m)?.[1] ?? body) as { result?: Record<string, unknown> };
	};
	const hello = await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } });
	expect(hello.result, JSON.stringify(hello)).toMatchObject({ capabilities: { events: {} } });
	const list = await ask("events/list", {});
	expect(list.result?.events, JSON.stringify(list)).toHaveLength(2);
});
