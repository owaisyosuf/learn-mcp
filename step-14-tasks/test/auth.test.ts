// Sign-in, tenant isolation and roles: who may call /mcp, and what each caller sees.
import { env, exports } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { BASE, connectTestUser, type TestUser } from "./auth-helpers.ts";
import { toolInputs } from "./mcp-helpers.ts";

// A signed-in call reads the tenants list in Neon, so these need the test database.
const itWithDb = it.skipIf(env.OWNER_DATABASE_URL === "");

const PROTOCOL_VERSION = "2026-07-28";

function toolCall(name: string, args: Record<string, unknown>, token?: string) {
	return exports.default.fetch(
		new Request(`${BASE}/mcp`, {
			method: "POST",
			headers: {
				...(token && { authorization: `Bearer ${token}` }),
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
}

interface ToolReply {
	result: { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown> };
}
async function callAs(user: TestUser, name: string, args: Record<string, unknown> = {}) {
	const response = await toolCall(name, args, user.token);
	const body = await response.text();
	expect(response.status, body).toBe(200);
	return JSON.parse(body.match(/^data: (.+)$/m)?.[1] ?? body) as ToolReply;
}

let alice: TestUser; // admin of her own company
let bob: TestUser; // admin of his own company
let carol: TestUser; // added to Alice's company as a member

beforeAll(async () => {
	alice = await connectTestUser("alice@example.com");
	bob = await connectTestUser("bob@example.com");
	carol = await connectTestUser("carol@example.com");
	// Make Carol a member of Alice's company and reconnect her token to it. In the real app
	// an admin would invite her; here we write the membership row directly.
	await env.AUTH_DB.prepare(
		`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?1, ?2, ?3, 'member', ?4)`,
	)
		.bind(crypto.randomUUID(), alice.orgId, carol.userId, new Date().toISOString())
		.run();
	carol = { ...carol, orgId: alice.orgId, token: await reissueFor(carol, alice.orgId) };
});

// Carol's token names her personal company. To act in Alice's company she needs a
// token for it: we ask the auth server for one with Carol's session pointing there.
// (A test shortcut: it signs a token with the same keys the server uses.)
async function reissueFor(user: TestUser, orgId: string): Promise<string> {
	const { createAuth } = await import("../src/auth.ts");
	const auth = createAuth({
		database: env.AUTH_DB,
		baseURL: env.BETTER_AUTH_URL,
		secret: env.BETTER_AUTH_SECRET,
	});
	const { signJWT } = await import("better-auth/plugins");
	const ctx = await auth.$context;
	const now = Math.floor(Date.now() / 1000);
	return signJWT(
		{ context: ctx } as never,
		{
			payload: {
				sub: user.userId,
				org_id: orgId,
				aud: `${env.BETTER_AUTH_URL}/mcp`,
				iss: `${env.BETTER_AUTH_URL}/api/auth`,
				azp: "test-client",
				scope: "openid",
				iat: now,
				exp: now + 600,
			},
		},
	);
}

it("refuses /mcp without a token, and says where to sign in", async () => {
	const response = await toolCall("list_company_members", {});
	expect(response.status).toBe(401);
	expect(response.headers.get("www-authenticate")).toContain(
		"/.well-known/oauth-protected-resource",
	);
});

it("refuses a made-up token", async () => {
	const response = await toolCall("list_company_members", {}, "not.a.token");
	expect(response.status).toBe(401);
});

it("puts every user in their own company as its admin on sign-up", async () => {
	const row = await env.AUTH_DB.prepare(
		`SELECT role FROM member WHERE userId = ?1 AND organizationId = ?2`,
	)
		.bind(alice.userId, alice.orgId)
		.first<{ role: string }>();
	expect(row?.role).toBe("admin");
	expect(alice.orgId).not.toBe(bob.orgId);
});

itWithDb("lets an admin list the company's members", async () => {
	const reply = await callAs(alice, "list_company_members");
	expect(reply.result.isError).toBeFalsy();
	const text = reply.result.content[0]!.text;
	expect(text).toContain("<alice@example.com> (admin)");
	expect(text).toContain("<carol@example.com> (member)");
	expect(text).not.toContain("bob@example.com");
});

itWithDb("refuses the admin tool to a member with a clear 403-style error", async () => {
	const reply = await callAs(carol, "list_company_members");
	expect(reply.result.isError).toBe(true);
	expect(reply.result.content[0]!.text).toContain("403");
});

itWithDb("demotes an admin on their very next call", async () => {
	const setRole = (role: string) =>
		env.AUTH_DB.prepare(`UPDATE member SET role = ?1 WHERE userId = ?2 AND organizationId = ?3`)
			.bind(role, alice.userId, alice.orgId)
			.run();
	expect((await callAs(alice, "list_company_members")).result.isError).toBeFalsy();
	await setRole("member");
	try {
		// The same token as a moment ago: only the row in D1 changed.
		const reply = await callAs(alice, "list_company_members");
		expect(reply.result.isError).toBe(true);
		expect(reply.result.content[0]!.text).toContain("403");
	} finally {
		await setRole("admin");
	}
});

itWithDb("ignores a tool argument that names another company", async () => {
	for (const key of ["org_id", "orgId", "organizationId", "company", "tenant"]) {
		const reply = JSON.stringify(await callAs(alice, "list_company_members", { [key]: bob.orgId, user_id: bob.userId }));
		expect(reply, key).toContain("alice@example.com");
		expect(reply, key).not.toContain("bob@example.com");
	}
});

itWithDb("no tool has an input for a company or a user", async () => {
	const tools = await toolInputs(alice);
	expect(tools.length).toBeGreaterThan(0);
	for (const { name, inputs } of tools) {
		expect(inputs.filter((input) => /org|tenant|company|user|member/i.test(input)), name).toEqual([]);
	}
});

itWithDb("shuts out a removed member on their very next call", async () => {
	// Still a member: the call is answered (with the members-only refusal), not shut out.
	expect((await callAs(carol, "list_company_members")).result.content[0]!.text).toContain("403");
	await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ?1 AND organizationId = ?2`)
		.bind(carol.userId, alice.orgId)
		.run();
	const response = await toolCall("list_company_members", {}, carol.token);
	expect(response.status).toBe(403);
});
