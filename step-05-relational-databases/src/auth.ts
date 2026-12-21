// Better Auth: the sign-in server ("the doorkeeper") for this MCP server.
// It keeps its register (users, sessions, OAuth clients, companies, members) in D1.
//
// This file does not import "cloudflare:workers", so Better Auth's CLI can load it
// in Node to generate the D1 schema (see auth-cli.config.ts).
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-fetch.ts";

export interface AuthSettings {
	// D1 in the Worker. The CLI passes an empty in-memory SQLite database instead.
	database: D1Database | BetterAuthOptions["database"];
	// The Worker's own address, e.g. https://learn-mcp-step-05.owais-piaic.workers.dev
	baseURL: string;
	// Signs cookies and the OAuth query. A secret, never in code or git.
	secret: string;
}

// Roles inside a company. The person who creates a company becomes its admin.
export const ROLES = ["member", "admin"] as const;
export type Role = (typeof ROLES)[number];

export function createAuth({ database, baseURL, secret }: AuthSettings) {
	const auth = betterAuth({
		appName: "Stockroom (learn-mcp step 05)",
		baseURL,
		secret,
		// Better Auth talks to D1 through its built-in Kysely D1 dialect.
		database,
		// Choice A: email + password, so there is no Google or GitHub app to set up.
		emailAndPassword: { enabled: true },

		databaseHooks: {
			user: {
				create: {
					// Every user belongs to a company. On sign-up, make a personal one.
					after: async (user) => {
						await auth.api.createOrganization({
							body: {
								name: `${user.name || user.email}'s company`,
								slug: `personal-${user.id.toLowerCase()}`,
								// Server-side call with no session: this user becomes its creator (admin).
								userId: user.id,
							},
						});
					},
				},
			},
			session: {
				create: {
					// Start each sign-in with a company selected: the user's first one.
					// (On sign-up the personal company may not exist yet; see consentReferenceId.)
					before: async (session) => ({
						data: { ...session, activeOrganizationId: await firstCompanyId(session.userId) },
					}),
				},
			},
		},

		plugins: [
			// Signs access tokens as JWTs and publishes the public keys (JWKS),
			// so /mcp can check a token without a database call.
			jwt(),

			// Companies (tenants), their members and roles.
			organization({
				creatorRole: "admin",
				// For now each user has only their personal company.
				allowUserToCreateOrganization: false,
			}),

			// The OAuth 2.1 server for MCP. Tokens it issues are bound to our /mcp
			// address (the audience), so they can't be replayed at another server.
			mcp({
				resource: `${baseURL}/mcp`,
				loginPage: "/login",
				consentPage: "/consent",
				// Dynamic Client Registration: deprecated in the 2026-07-28 spec but still
				// allowed, as a fallback for clients that don't use CIMD yet.
				allowDynamicClientRegistration: true,
				allowUnauthenticatedClientRegistration: true,
				// The company chosen at sign-in becomes the consent's reference ID...
				postLogin: {
					page: "/login",
					shouldRedirect: () => false,
					consentReferenceId: async ({ session, user }) =>
						(session.activeOrganizationId as string | null | undefined) ??
						(await firstCompanyId(user.id)) ??
						undefined,
				},
				// ...and goes into every access token as org_id. /mcp reads it from the
				// verified token, never from a tool argument.
				customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),
			}),

			// Client ID Metadata Documents: the client_id is an https URL to the app's
			// own description (e.g. ChatGPT's https://chatgpt.com/oauth/client.json).
			cimd({
				fetchClientMetadataResource,
				metadataProfile: "mcp-2026-07-28",
			}),
		],
	});

	// The first company the user is a member of, or null. Read from D1 each time.
	async function firstCompanyId(userId: string): Promise<string | null> {
		const { adapter } = await auth.$context;
		const [membership] = await adapter.findMany<{ organizationId: string }>({
			model: "member",
			where: [{ field: "userId", value: userId }],
			limit: 1,
		});
		return membership?.organizationId ?? null;
	}

	return auth;
}

export type Auth = ReturnType<typeof createAuth>;
