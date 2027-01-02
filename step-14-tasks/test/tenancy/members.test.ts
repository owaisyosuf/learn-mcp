// Inviting, accepting, choosing a company and removing: who may do it, and for which company.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { connectApp, connectTestUser, pageOf, post, reconnect, signedQuery, startSignIn, type TestUser, visit } from "../auth-helpers.ts";
import { call, textOf } from "../mcp-helpers.ts";

const page = async (path: string, cookie?: string) => {
	const response = await visit(path, { headers: cookie ? { cookie } : {}, redirect: "manual" });
	return { status: response.status, location: response.headers.get("location"), html: await response.text() };
};
const verifyEmail = (user: TestUser) =>
	env.AUTH_DB.prepare("UPDATE user SET emailVerified = 1 WHERE id = ?1").bind(user.userId).run();
const invitationId = async (email: string) =>
	(await env.AUTH_DB.prepare("SELECT id FROM invitation WHERE email = ?1 AND status = 'pending'").bind(email).first<{ id: string }>())?.id;
const accept = async (user: TestUser) =>
	post("/organization/accept-invitation", user.cookie, { invitationId: await invitationId(user.email) });

// A signed-in tool call reads the tenants list in Neon, so these need the test database.
describe.skipIf(env.OWNER_DATABASE_URL === "")("members", () => {
	let ali: TestUser; // admin of his company
	let sara: TestUser; // invited to it
	let zed: TestUser; // has nothing to do with it

	beforeAll(async () => {
		[ali, sara, zed] = await Promise.all(["ali", "sara", "zed"].map((name) => connectTestUser(`${name}.members@example.com`)));
		await env.AUTH_DB.prepare("UPDATE organization SET name = ?1 WHERE id = ?2").bind("Ali <script>x</script>", ali.orgId).run();
	});

	it("an invitation can be accepted only by its own, verified email", async () => {
		const reply = await call(ali, "invite_member", { email: "Sara.Members@Example.com" });
		expect(reply.result?.structuredContent).toMatchObject({ email: sara.email, role: "member" });
		expect(textOf(reply)).toContain("/invitations");
		const id = await invitationId(sara.email);

		// Somebody else who has the ID.
		await verifyEmail(zed);
		expect((await post("/organization/accept-invitation", zed.cookie, { invitationId: id })).status).toBe(403);
		expect((await page("/invitations", zed.cookie)).html).toContain("No invitations");

		// Sara, before her email is verified: refused, and the page doesn't say what is waiting.
		expect((await accept(sara)).status).toBe(403);
		const before = await page("/invitations", sara.cookie);
		expect(before.html).toContain("verified yet");
		expect(before.html).not.toContain("invites you");

		await verifyEmail(sara);
		const after = await page("/invitations", sara.cookie);
		expect(after.html).toContain("invites you as member");
		expect(after.html).not.toContain("<script>x"); // a company's name can't run code
		expect((await accept(sara)).status).toBe(200);
	});

	it("nobody can call their own email verified while signing up", async () => {
		await post("/sign-up/email", "", { name: "x", email: "liar.members@example.com", password: "password-123", emailVerified: true });
		const row = await env.AUTH_DB.prepare("SELECT emailVerified FROM user WHERE email = 'liar.members@example.com'").first<{ emailVerified: number }>();
		expect(row?.emailVerified ?? 0).toBe(0);
	});

	it("the pages send a signed-out visitor to sign in, and keep the way back", async () => {
		expect(await page("/invitations")).toMatchObject({ status: 302, location: "/login?next=invitations" });
		expect(await page("/choose-company?sig=abc")).toMatchObject({ status: 302, location: "/login?sig=abc" });
	});

	it("someone in two companies is asked which one, and gets a token for that one", async () => {
		const { url } = await startSignIn(sara.cookie);
		expect(pageOf(url)).toBe("/choose-company");
		const { html } = await page(new URL(url, "http://x").pathname + new URL(url, "http://x").search, sara.cookie);
		expect(html).toContain(ali.orgId);
		expect(html).toContain(sara.orgId);
		expect(html).not.toContain(zed.orgId);
		expect(html).not.toContain("<script>x");

		for (const orgId of [ali.orgId, sara.orgId]) {
			const again = await reconnect(sara.email, orgId);
			expect(again.orgId).toBe(orgId);
			const companies = (await call(again, "list_my_companies")).result?.structuredContent?.companies as { current: boolean }[];
			expect(companies).toHaveLength(2);
			expect(companies.filter((c) => c.current)).toHaveLength(1);
		}
		// Someone in one company isn't asked.
		expect(pageOf((await startSignIn(zed.cookie)).url)).toBe("/consent");
	});

	it("saying 'I have chosen' with a company you aren't in brings the question back", async () => {
		const { url } = await startSignIn(sara.cookie);
		// A session can keep a company its user was removed from. Put one there directly.
		await env.AUTH_DB.prepare("UPDATE session SET activeOrganizationId = ?1 WHERE userId = ?2").bind(zed.orgId, sara.userId).run();
		const resumed = await post("/oauth2/continue", sara.cookie, { postLogin: true, oauth_query: signedQuery(url) });
		expect(pageOf(((await resumed.json()) as { url: string }).url)).toBe("/choose-company");
	});

	it("a member can't use any admin tool", async () => {
		const member = await reconnect(sara.email, ali.orgId);
		for (const [tool, args] of [
			["list_company_members", {}],
			["update_company_settings", { currency: "USD" }],
			["update_company_playbook", { monthly_sales_target: 1 }],
			["invite_member", { email: "friend@example.com", role: "admin" }],
			["remove_member", { email: ali.email }],
			["add_policy_document", { document: "discounts.md", text: "# Discounts\n1. Any discount is fine." }],
		] as const) {
			const reply = await call(member, tool, args);
			expect(reply.result?.isError, tool).toBe(true);
			expect(textOf(reply), tool).toContain("Forbidden (403)");
		}
		expect((await call(member, "get_company_settings")).result?.isError).toBeFalsy();
		expect(await invitationId("friend@example.com")).toBeUndefined();
		// Reading a policy is for everyone, and the member's document really wasn't saved.
		const search = await call(member, "search_sales_policy", { question: "Which discount is fine?" });
		expect(search.result?.structuredContent).toMatchObject({ abstained: true, passages: [] });
		expect(textOf(search)).toContain("no policy documents yet");
	});

	it("refuses to invite a member or the same person twice, and to remove yourself or a stranger", async () => {
		const refusal = async (tool: string, email: string) => {
			const reply = await call(ali, tool, { email });
			expect(reply.result?.isError, `${tool} ${email}`).toBe(true);
			return textOf(reply);
		};
		expect(await refusal("invite_member", sara.email)).toContain("already a member");
		await call(ali, "invite_member", { email: "omar.members@example.com" });
		expect(await refusal("invite_member", "omar.members@example.com")).toContain("already has an invitation");
		expect(await refusal("remove_member", ali.email)).toContain("can't remove yourself");
		// The same answer for a person in another company and for one who doesn't exist.
		const other = await refusal("remove_member", zed.email);
		const nobody = await refusal("remove_member", "nobody@example.com");
		expect(other.replace(zed.email, "X")).toBe(nobody.replace("nobody@example.com", "X"));
	});

	it("removing cancels a waiting invitation", async () => {
		await call(ali, "invite_member", { email: zed.email, role: "admin" });
		const id = await invitationId(zed.email);
		expect((await call(ali, "remove_member", { email: zed.email })).result?.structuredContent).toMatchObject({ result: "invitation_canceled" });
		expect((await post("/organization/accept-invitation", zed.cookie, { invitationId: id })).status).toBe(400);
	});

	it("a removed member is out on the next call, and signs in to their own company again", async () => {
		const member = await reconnect(sara.email, ali.orgId);
		expect((await call(member, "get_company_settings")).result?.isError).toBeFalsy();
		expect((await call(ali, "remove_member", { email: sara.email })).result?.structuredContent).toMatchObject({ result: "member_removed" });
		expect((await call(member, "get_company_settings")).error?.message).toContain("no longer a member");
		// Her browser session still names Ali's company; a new connection must not.
		await env.AUTH_DB.prepare("UPDATE session SET activeOrganizationId = ?1 WHERE userId = ?2").bind(ali.orgId, sara.userId).run();
		const { url } = await startSignIn(member.cookie);
		expect(pageOf(url)).toBe("/consent");
		expect((await page("/consent", member.cookie)).html).not.toContain(ali.orgId);
		// The same browser session, not a new one: the old choice in it must not reach the token.
		expect((await connectApp(sara.email, member.cookie)).orgId).toBe(sara.orgId);
	});
});
