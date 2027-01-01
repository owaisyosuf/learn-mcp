// The tenant module: the ONE place that decides which company a request is for.
//
// The token (checked by requireMcpAuth in index.ts) says who the user is (sub) and which
// company they chose when they connected (org_id). It speaks for that one company for its
// whole life. Nothing here ever reads a tool's input, so no argument can change the company.
//
// Membership and role are NOT taken from the token: they are read from D1 on every request.
// A removed member, or an admin who was made a member, loses the access on the next call,
// even though their token is still valid.
import type { JWTPayload } from "jose";
import { ROLES, type Role } from "./auth.ts";
import { forTenant } from "./db.ts";

// shared: the company's rows live in the shared tables, behind row-level security.
// enterprise: the company has a Neon database of its own.
export type Tier = "shared" | "enterprise";

// The "company card" every handler gets. Tools read it and never build one themselves.
export interface TenantContext {
	readonly orgId: string;
	readonly userId: string;
	readonly role: Role;
	readonly tier: Tier;
	// The name of the binding that reaches the company's rows. For the router only.
	readonly database: string;
}

// Where the facts come from: members in D1, the tenants list in the shared Neon database.
export type TenantStores = Pick<Env, "AUTH_DB" | "HYPERDRIVE">;

export type TenantResult =
	| { ok: true; tenant: TenantContext }
	| { ok: false; reason: "no_company" | "not_a_member" };

// Token -> card. Used by the guard in front of /mcp, once per request.
export async function resolveTenant(stores: TenantStores, claims: JWTPayload): Promise<TenantResult> {
	const userId = claims.sub;
	const orgId = claims.org_id;
	if (typeof userId !== "string" || typeof orgId !== "string" || !userId || !orgId) {
		return { ok: false, reason: "no_company" };
	}
	return loadTenant(stores, { orgId, userId });
}

// The fresh check itself. Later steps call it again with a TenantEnvelope, right before
// background work changes anything, because the user may have been removed in between.
export async function loadTenant(
	stores: TenantStores,
	{ orgId, userId }: Pick<TenantContext, "orgId" | "userId">,
): Promise<TenantResult> {
	// No row means: not (or no longer) in this company.
	const row = await stores.AUTH_DB
		.prepare(`SELECT role FROM member WHERE userId = ?1 AND organizationId = ?2 LIMIT 1`)
		.bind(userId, orgId)
		.first<{ role: string }>();
	if (!row) return { ok: false, reason: "not_a_member" };

	// Any role we don't know is treated as the one with the fewest rights.
	const role: Role = (ROLES as readonly string[]).includes(row.role) ? (row.role as Role) : "member";
	const { tier, database } = await readTier(stores.HYPERDRIVE.connectionString, orgId);
	// Frozen, so a handler can't change the company halfway through a request.
	return { ok: true, tenant: Object.freeze({ orgId, userId, role, tier, database }) };
}

// Only for writing down what became of a company's background work when its user is gone: which
// database the company is in, and no right to do anything there.
export async function companyDatabase(stores: Pick<TenantStores, "HYPERDRIVE">, orgId: string): Promise<string> {
	return (await readTier(stores.HYPERDRIVE.connectionString, orgId)).database;
}

// The company's line in the tenants list (migration 0008). Read fresh each time: with an old
// copy, a company that just moved could still save orders in the database it left.
async function readTier(sharedDatabase: string, orgId: string): Promise<{ tier: Tier; database: string }> {
	const { rows } = await forTenant({ connectionString: sharedDatabase, orgId }, (db) =>
		db.query<{ tier: Tier; database: string }>(
			"SELECT tier, database_binding AS database FROM tenants WHERE org_id = $1",
			[orgId],
		),
	);
	// Not on the list: an ordinary company, on the shared tier.
	return rows[0] ?? { tier: "shared", database: "HYPERDRIVE" };
}

// ------------------------------------------------------------------- names

// Each piece is encoded, so a ":" inside one can't pass for the start of the next piece.
function name(pieces: string[]): string {
	if (pieces.some((piece) => piece === "")) throw new Error("A tenant-scoped name can't have an empty part.");
	return pieces.map(encodeURIComponent).join(":");
}

// Workers KV keys: tenantKey(ctx, "settings") -> org:<orgId>:settings
// It needs at least one part, so nobody stores something under the bare company.
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: [string, ...string[]]): string {
	return name(["org", ctx.orgId, ...parts]);
}

// Durable Object names (step 11): one object per user per company.
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">): string {
	return name(["org", ctx.orgId, "user", ctx.userId]);
}

// ---------------------------------------------------------------- envelope

// Travels with every queue message, Workflow run, task and event in later steps. It has no
// role and no tier on purpose: they can change before the work runs, so the handler must
// call loadTenant again instead of trusting what was true when the work began.
export interface TenantEnvelope {
	readonly orgId: string;
	readonly userId: string;
	readonly requestId: string;
}

export function tenantEnvelope(ctx: TenantContext, requestId: string = crypto.randomUUID()): TenantEnvelope {
	return { orgId: ctx.orgId, userId: ctx.userId, requestId };
}
