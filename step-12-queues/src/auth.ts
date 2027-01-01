// Better Auth: the sign-in server ("the doorkeeper") for this MCP server.
// It keeps its register (users, sessions, OAuth clients, companies, members) in D1.
//
// This file does not import "cloudflare:workers", so Better Auth's CLI can load it
// in Node to generate the D1 schema (see auth-cli.config.ts).
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { jwt, organization, type OrganizationOptions } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-fetch.ts";

export interface AuthSettings {
	// D1 in the Worker. The CLI passes an empty in-memory SQLite database instead.
	database: D1Database | BetterAuthOptions["database"];
	// The Worker's own address, e.g. https://learn-mcp-step-12.<your-subdomain>.workers.dev
	baseURL: string;
	// Signs cookies and the OAuth query. A secret, never in code or git.
	secret: string;
}

// Roles inside a company. The person who creates a company becomes its admin.
export const ROLES = ["member", "admin"] as const;
export type Role = (typeof ROLES)[number];

// Companies (tenants), their members and roles. src/members.ts uses the same options.
export const ORGANIZATION_OPTIONS = {
	creatorRole: "admin",
	// A user gets a personal company on sign-up, and joins others by invitation.
	allowUserToCreateOrganization: false,
	invitationExpiresIn: 7 * 24 * 60 * 60, // seconds: one week
	// Anyone can sign up with an address that isn't theirs, so an invitation needs a verified one.
	requireEmailVerificationOnInvitation: true,
} satisfies OrganizationOptions;

export function createAuth({ database, baseURL, secret }: AuthSettings) {
	const auth = betterAuth({
		appName: "Stockroom (learn-mcp step 09)",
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
					// (On sign-up the personal company may not exist yet; consentReferenceId finds it.)
					before: async (session) => ({
						data: { ...session, activeOrganizationId: (await companyIds(session.userId))[0] ?? null },
					}),
				},
			},
		},

		plugins: [
			// Signs access tokens as JWTs and publishes the public keys (JWKS),
			// so /mcp can check a token without a database call.
			jwt(),

			organization(ORGANIZATION_OPTIONS),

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
				// Someone in two or more companies picks one each time they connect an app.
				postLogin: {
					page: "/choose-company",
					// isContinuation: they are coming back from that page. The browser says so, not us,
					// so it only counts if the session now holds a company they really belong to.
					shouldRedirect: async ({ session, user, isContinuation }) => {
						const companies = await companyIds(user.id);
						if (companies.length < 2) return false;
						return !isContinuation || !companies.includes(session.activeOrganizationId as string);
					},
					// The company they chose becomes the consent's reference ID...
					consentReferenceId: async ({ session, user }) => {
						const companies = await companyIds(user.id);
						// The session can still hold a company they were removed from, so check it.
						const chosen = session.activeOrganizationId as string | null | undefined;
						if (chosen && companies.includes(chosen)) return chosen;
						// One company: nothing to choose. Several and no valid choice: no company, and
						// /mcp refuses a token without one.
						return companies.length === 1 ? companies[0] : undefined;
					},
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

	// The companies the user is a member of now. Read from D1 each time.
	async function companyIds(userId: string): Promise<string[]> {
		const { adapter } = await auth.$context;
		const memberships = await adapter.findMany<{ organizationId: string }>({
			model: "member",
			where: [{ field: "userId", value: userId }],
			limit: 100,
		});
		return memberships.map((membership) => membership.organizationId);
	}

	return auth;
}

export type Auth = ReturnType<typeof createAuth>;
