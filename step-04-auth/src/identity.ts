// Who is calling: turns a verified token into the user, company and role the tools use.
//
// The token (checked by requireMcpAuth in index.ts) says *who* the user is (sub) and
// *which company* they chose when they connected (org_id). It does not carry the role:
// the role is read from D1 on every request, so removing someone from a company, or
// changing their role, takes effect on their very next call.
import type { JWTPayload } from "jose";
import { ROLES, type Role } from "./auth.ts";

export interface Identity {
	userId: string;
	orgId: string;
	role: Role;
}

export type IdentityResult =
	| { ok: true; identity: Identity }
	| { ok: false; reason: "no_company" | "not_a_member" };

export async function resolveIdentity(db: D1Database, claims: JWTPayload): Promise<IdentityResult> {
	const userId = claims.sub;
	const orgId = claims.org_id;
	if (typeof userId !== "string" || typeof orgId !== "string") {
		return { ok: false, reason: "no_company" };
	}

	// The membership row, fresh from D1. No row means: not (or no longer) in this company.
	const row = await db
		.prepare(`SELECT role FROM member WHERE userId = ?1 AND organizationId = ?2 LIMIT 1`)
		.bind(userId, orgId)
		.first<{ role: string }>();
	if (!row) return { ok: false, reason: "not_a_member" };

	// Any role we don't know is treated as the one with the fewest rights.
	const role: Role = (ROLES as readonly string[]).includes(row.role) ? (row.role as Role) : "member";
	return { ok: true, identity: { userId, orgId, role } };
}

// Every KV key for a user's notes starts with this, so one user's list or read
// can never reach another user's notes, or another company's.
export function notePrefix({ orgId, userId }: Identity): string {
	return `org:${orgId}:user:${userId}:note:`;
}
