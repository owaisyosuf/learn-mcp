// The tenant module on its own: the card, the names and the envelope.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
	loadTenant,
	resolveTenant,
	type TenantContext,
	tenantEnvelope,
	tenantKey,
	tenantObjectName,
} from "../src/tenant.ts";

const ali: TenantContext = { orgId: "ali", userId: "sara", role: "member", tier: "shared", database: "HYPERDRIVE" };
const bilal: TenantContext = { orgId: "bilal", userId: "sara", role: "admin", tier: "shared", database: "HYPERDRIVE" };

async function addMember(role: string) {
	const [orgId, userId] = [crypto.randomUUID(), crypto.randomUUID()];
	const now = new Date().toISOString();
	await env.AUTH_DB.batch([
		env.AUTH_DB.prepare(`INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?1, 'Test', ?2, 0, ?3, ?3)`).bind(userId, `${userId}@example.com`, now),
		env.AUTH_DB.prepare(`INSERT INTO organization (id, name, slug, createdAt) VALUES (?1, 'Test', ?1, ?2)`).bind(orgId, now),
		env.AUTH_DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?1, ?2, ?3, ?4, ?5)`).bind(crypto.randomUUID(), orgId, userId, role, now),
	]);
	return { orgId, userId };
}

// The tenants list is in Neon, so building a whole card needs the test database.
const hasDb = env.OWNER_DATABASE_URL !== "";

describe.skipIf(!hasDb)("tenant context", () => {
	it("takes the company and user from the token, and the role from D1", async () => {
		const { orgId, userId } = await addMember("member");
		// A role inside the token is ignored: only the membership row counts.
		const result = await resolveTenant(env, { sub: userId, org_id: orgId, role: "admin" });
		expect(result).toEqual({ ok: true, tenant: { orgId, userId, role: "member", tier: "shared", database: "HYPERDRIVE" } });
	});

	it("treats a role it doesn't know as member", async () => {
		const result = await loadTenant(env, await addMember("superuser"));
		expect(result.ok && result.tenant.role).toBe("member");
	});

	it("refuses a token with no company, and a user who is not in the company", async () => {
		const mine = await addMember("admin");
		const other = await addMember("admin");
		expect(await resolveTenant(env, { sub: mine.userId })).toEqual({ ok: false, reason: "no_company" });
		expect(await resolveTenant(env, { org_id: mine.orgId })).toEqual({ ok: false, reason: "no_company" });
		expect(await resolveTenant(env, { sub: mine.userId, org_id: other.orgId })).toEqual({
			ok: false,
			reason: "not_a_member",
		});
	});

	it("can't be changed by a handler", async () => {
		const result = await loadTenant(env, await addMember("member"));
		if (!result.ok) throw new Error("expected a tenant");
		expect(() => Object.assign(result.tenant, { orgId: "bilal" })).toThrow(TypeError);
	});
});

describe("tenant-scoped names", () => {
	it("start with the company", () => {
		expect(tenantKey(ali, "settings")).toBe("org:ali:settings");
		expect(tenantKey(ali, "limits", "2026-12")).toBe("org:ali:limits:2026-12");
		expect(tenantObjectName(ali)).toBe("org:ali:user:sara");
	});

	it("differ between companies, also for the same user", () => {
		expect(tenantKey(ali, "settings")).not.toBe(tenantKey(bilal, "settings"));
		expect(tenantObjectName(ali)).not.toBe(tenantObjectName(bilal));
	});

	it("can't be forged with a ':' or an empty part", () => {
		expect(tenantKey({ orgId: "ali:x" }, "y")).not.toBe(tenantKey({ orgId: "ali" }, "x", "y"));
		expect(tenantKey(ali, "a:b")).not.toBe(tenantKey(ali, "a", "b"));
		expect(() => tenantKey(ali, "")).toThrow();
		expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();
		expect(() => tenantObjectName({ orgId: "ali", userId: "" })).toThrow();
	});
});

describe("tenant envelope", () => {
	it("carries the company, user and request, and never a role or tier to trust later", () => {
		expect(tenantEnvelope(ali, "r-1")).toEqual({ orgId: "ali", userId: "sara", requestId: "r-1" });
		expect(tenantEnvelope(ali).requestId).not.toBe(tenantEnvelope(ali).requestId);
	});

	it.skipIf(!hasDb)("can be checked again later, and stops once the user is removed", async () => {
		const member = await addMember("admin");
		const before = await loadTenant(env, member);
		if (!before.ok) throw new Error("expected a tenant");
		const envelope = tenantEnvelope(before.tenant);
		await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ?1`).bind(member.userId).run();
		expect(await loadTenant(env, envelope)).toEqual({ ok: false, reason: "not_a_member" });
	});
});
