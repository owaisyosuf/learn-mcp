// Who belongs to which company. All of it is in D1, where there is NO row-level security, so
// every function here takes the company from the tenant context or the signed-in session.
//
// Better Auth's own endpoints for this expect a browser session, not a connector's token. So
// the tools write through Better Auth's organization adapter instead, and index.ts checks the
// caller's admin role (fresh from D1) before calling anything that changes members.
import { getOrgAdapter } from "better-auth/plugins";
import { type Auth, ORGANIZATION_OPTIONS, type Role } from "./auth.ts";
import type { TenantContext } from "./tenant.ts";

// A refusal the person can do something about. Its message is safe to show.
export class MemberProblem extends Error {}

const MAX_PENDING_INVITATIONS = 50;

// The cast: Better Auth types its context by our exact options, and this function asks for the general type.
const adapterOf = async (auth: Auth) =>
	getOrgAdapter((await auth.$context) as unknown as Parameters<typeof getOrgAdapter>[0], ORGANIZATION_OPTIONS);

export interface Company {
	id: string;
	name: string;
	role: string;
}

// The companies one person belongs to.
export async function companiesOf(db: D1Database, userId: string): Promise<Company[]> {
	const { results } = await db
		.prepare(
			`SELECT o.id AS id, o.name AS name, m.role AS role
			 FROM member m JOIN organization o ON o.id = m.organizationId
			 WHERE m.userId = ?1
			 ORDER BY o.name, o.id
			 LIMIT 100`,
		)
		.bind(userId)
		.all<Company>();
	return results;
}

export interface OpenInvitation {
	id: string;
	company: string;
	role: string;
	invitedBy: string;
}

// Invitations waiting for one email. Call it only for a VERIFIED email: anyone can type
// somebody else's address into the sign-up form.
export async function invitationsFor(db: D1Database, email: string): Promise<OpenInvitation[]> {
	const { results } = await db
		.prepare(
			`SELECT i.id AS id, o.name AS company, i.role AS role, u.email AS invitedBy
			 FROM invitation i JOIN organization o ON o.id = i.organizationId JOIN user u ON u.id = i.inviterId
			 WHERE i.email = ?1 AND i.status = 'pending' AND i.expiresAt > ?2
			 ORDER BY i.createdAt
			 LIMIT 100`,
		)
		.bind(email.toLowerCase(), new Date().toISOString())
		.all<OpenInvitation>();
	return results;
}

export async function inviteMember(auth: Auth, tenant: TenantContext, input: { email: string; role: Role }): Promise<{ expiresAt: Date }> {
	const adapter = await adapterOf(auth);
	const email = input.email.toLowerCase();
	const organizationId = tenant.orgId;

	if (await adapter.findMemberByEmail({ email, organizationId })) {
		throw new MemberProblem(`${email} is already a member of your company.`);
	}
	const pending = await adapter.findPendingInvitations({ organizationId });
	const mine = pending.find((invitation) => invitation.email === email);
	if (mine) {
		throw new MemberProblem(
			`${email} already has an invitation waiting, as ${mine.role}. To change it, use remove_member to cancel it, then invite again.`,
		);
	}
	if (pending.length >= MAX_PENDING_INVITATIONS) {
		throw new MemberProblem(`Your company already has ${pending.length} invitations waiting. Cancel some with remove_member first.`);
	}
	const { expiresAt } = await adapter.createInvitation({
		invitation: { email, role: input.role, organizationId, teamIds: [] },
		user: { id: tenant.userId } as Parameters<typeof adapter.createInvitation>[0]["user"], // only the id is used
	});
	return { expiresAt: new Date(expiresAt) };
}

// Takes someone out of the company, and cancels any invitation waiting for them, so they
// can't walk back in with it. Their token still exists, but the tenant module finds no
// membership on their next call and refuses it.
export async function removeMember(auth: Auth, tenant: TenantContext, input: { email: string }): Promise<{ wasMember: boolean }> {
	const adapter = await adapterOf(auth);
	const email = input.email.toLowerCase();
	const organizationId = tenant.orgId;

	const member = await adapter.findMemberByEmail({ email, organizationId });
	// The caller is an admin and always stays, so the company is never left without one.
	if (member?.userId === tenant.userId) {
		throw new MemberProblem("You can't remove yourself. Ask another admin of your company to do it.");
	}
	const invitations = await adapter.findPendingInvitation({ email, organizationId });
	if (!member && invitations.length === 0) {
		// The same words for a stranger and for someone in another company: it must not tell which.
		throw new MemberProblem(`${email} is not a member of your company and has no invitation waiting.`);
	}
	for (const { id } of invitations) {
		await adapter.updateInvitation({ invitationId: id, status: "canceled", fromStatus: "pending" });
	}
	if (member) await adapter.deleteMember({ memberId: member.id, organizationId, userId: member.userId });
	return { wasMember: Boolean(member) };
}
