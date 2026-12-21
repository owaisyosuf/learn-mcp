import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { createAuth } from "./auth.ts";
import { type Identity, resolveIdentity } from "./identity.ts";
import { consentPage, loginPage } from "./pages.ts";

// An error the model can act on: what went wrong, then what to do next.
function toolError(text: string) {
	return { isError: true, content: [{ type: "text" as const, text }] };
}

// The factory: it runs once for EVERY request and returns a brand-new server,
// built for the one signed-in user who sent that request. The data lives in D1
// and Neon, not here, so any copy of the Worker can answer any call.
function createServer(identity: Identity): McpServer {
	const server = new McpServer({ name: "learn-mcp-step-05", version: "1.0.0" });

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
