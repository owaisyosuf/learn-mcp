// The draft order: a diary (Durable Object) per user, and submit_draft, which turns it into one
// order in Neon. First the object alone, then the tools through /mcp.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../db/seed-demo.ts";
import { withDb } from "../src/db.ts";
import { loadTenant, tenantObjectName } from "../src/tenant.ts";
import { type UserState, userState } from "../src/user-state.ts";
import { MAX_ORDER_LINES } from "../src/widget-data.ts";
import { connectTestUser, type TestUser } from "./auth-helpers.ts";
import { call, removeCompanies, textOf, toolInputs } from "./mcp-helpers.ts";

const line = (product: string, quantity: number) => ({ product, quantity });
const add = (diary: DurableObjectStub<UserState>, items: { product: string; quantity: number }[], customer: string | null = null) =>
	diary.change({ customer, items });

describe("the diary itself", () => {
	it("the same user ID in two companies, and two users in one, never share an object", async () => {
		const people = [
			{ orgId: "org-a", userId: "ali" },
			{ orgId: "org-b", userId: "ali" },
			{ orgId: "org-a", userId: "hina" },
		];
		const diaries = people.map((person) => userState(env, person));
		expect(new Set(diaries.map((diary) => String(diary.id))).size).toBe(3);
		expect(tenantObjectName(people[0]!)).toBe("org:org-a:user:ali");

		await add(diaries[0]!, [line("Rice", 10)]);
		expect((await diaries[0]!.view()).draft?.items).toEqual([line("Rice", 10)]);
		expect((await diaries[1]!.view()).draft).toBeNull();
		expect((await diaries[2]!.view()).draft).toBeNull();
		// The same person gets the same diary back.
		expect((await userState(env, { orgId: "org-a", userId: "ali" }).view()).draft?.items).toHaveLength(1);
	});

	it("an ID with a colon in it can't pass for another person's", () => {
		const forged = userState(env, { orgId: "org-a:user:ali", userId: "x" });
		expect(String(forged.id)).not.toBe(String(userState(env, { orgId: "org-a", userId: "ali:user:x" }).id));
	});

	it("a quantity is the new total: the same call twice changes nothing more, and 0 takes a line out", async () => {
		const diary = userState(env, { orgId: "org-total", userId: "ali" });
		await add(diary, [line("Rice", 10), line("Ghee", 2)], "Bilal Store");
		await add(diary, [line("rice", 15)]);
		await add(diary, [line("rice", 15)]); // the app sent it again
		expect((await diary.view()).draft).toMatchObject({ customer: "Bilal Store", items: [line("Rice", 15), line("Ghee", 2)] });
		await add(diary, [line("Ghee", 0)]);
		expect((await diary.view()).draft?.items).toEqual([line("Rice", 15)]);
	});

	it("changes sent at the same moment are all kept", async () => {
		const diary = userState(env, { orgId: "org-parallel", userId: "ali" });
		await Promise.all(Array.from({ length: 10 }, (_, i) => add(diary, [line(`Product ${i}`, i + 1)])));
		expect((await diary.view()).draft?.items).toHaveLength(10);
	});

	it("the draft is still there after the object was stopped", async () => {
		const diary = userState(env, { orgId: "org-restart", userId: "ali" });
		await add(diary, [line("Rice", 10)]);
		await evictDurableObject(diary);
		expect((await diary.view()).draft?.items).toEqual([line("Rice", 10)]);
	});

	it("refuses one product too many, and keeps the draft as it was", async () => {
		const diary = userState(env, { orgId: "org-many", userId: "ali" });
		await add(diary, Array.from({ length: MAX_ORDER_LINES }, (_, i) => line(`Product ${i}`, 1)));
		expect(await add(diary, [line("One more", 1)])).toEqual({ ok: false, reason: "too_many_lines" });
		expect((await diary.view()).draft?.items).toHaveLength(MAX_ORDER_LINES);
	});

	it("a draft being submitted can't be changed, and an old submit can't remove a newer draft", async () => {
		const diary = userState(env, { orgId: "org-frozen", userId: "ali" });
		await add(diary, [line("Rice", 10)], "Bilal Store");
		const first = (await diary.beginSubmit()).draft!;
		expect(await add(diary, [line("Rice", 99)])).toEqual({ ok: false, reason: "submitting" });

		await diary.clear();
		await add(diary, [line("Ghee", 1)]);
		await diary.finishSubmit(first.id, "SO-1"); // the slow reply arrives now
		expect((await diary.view()).draft?.items).toEqual([line("Ghee", 1)]);
	});

	it("a draft without a customer or a product is not ready, and stays open", async () => {
		const diary = userState(env, { orgId: "org-incomplete", userId: "ali" });
		expect(await diary.beginSubmit()).toMatchObject({ ready: false, draft: null });
		await add(diary, [line("Rice", 10)]);
		expect(await diary.beginSubmit()).toMatchObject({ ready: false, draft: { submitting: false } });
	});
});

describe.skipIf(env.OWNER_DATABASE_URL === "")("the draft tools", () => {
	let sara: TestUser;
	let omar: TestUser; // another company, no data
	const diaryOf = (user: TestUser) => userState(env, user);
	const orders = (user: TestUser) =>
		withDb(env.OWNER_DATABASE_URL, async (db) =>
			(await db.query<{ order_no: string; draft_id: string | null; created_by: string | null }>(
				"SELECT order_no, draft_id, created_by FROM orders WHERE org_id = $1 AND created_by IS NOT NULL ORDER BY order_id",
				[user.orgId],
			)).rows,
		);

	beforeAll(async () => {
		[sara, omar] = await Promise.all([connectTestUser("sara.drafts@example.com"), connectTestUser("omar.drafts@example.com")]);
		await withDb(env.OWNER_DATABASE_URL, (db) => copyDemoData(db, sara.orgId));
	});
	afterAll(async () => {
		if (sara && omar) await removeCompanies([sara.orgId, omar.orgId]);
	});

	it("no draft tool takes a company, user or draft ID", async () => {
		const drafts = (await toolInputs(sara)).filter(({ name }) => name.includes("draft"));
		expect(Object.fromEntries(drafts.map(({ name, inputs }) => [name, inputs.sort()]))).toEqual({
			add_to_draft: ["customer", "items", "product", "total_quantity"],
			view_draft: [],
			clear_draft: [],
			submit_draft: [],
		});
	});

	it("builds an order over several calls, submits it, and clears the draft only then", async () => {
		await call(sara, "add_to_draft", { items: [{ product: "Basmati Rice 5kg", total_quantity: 10 }] });
		await call(sara, "add_to_draft", { customer: "Bilal Store", items: [{ product: "Daal Chana 1kg", total_quantity: 3 }] });
		await call(sara, "add_to_draft", { items: [{ product: "Basmati Rice 5kg", total_quantity: 2 }] });
		const view = await call(sara, "view_draft");
		expect(view.result?.structuredContent).toEqual({
			customer: "Bilal Store",
			items: [line("Basmati Rice 5kg", 2), line("Daal Chana 1kg", 3)],
			last_order_no: null,
		});
		expect(await orders(sara)).toEqual([]); // nothing in Neon yet

		const saved = await call(sara, "submit_draft");
		expect(saved.result?.structuredContent, textOf(saved)).toMatchObject({ order_no: "SO-1078", customer: "Bilal Store", total: 4270 });
		expect(await orders(sara)).toMatchObject([{ order_no: "SO-1078", created_by: sara.userId }]);

		const after = await call(sara, "view_draft");
		expect(after.result?.structuredContent).toEqual({ customer: null, items: [], last_order_no: "SO-1078" });
		// The app never got the reply, and submits again.
		const again = await call(sara, "submit_draft");
		expect(again.result?.isError).toBe(true);
		expect(textOf(again)).toContain("already saved as order SO-1078");
		expect(await orders(sara)).toHaveLength(1);
	});

	it("a wrong name saves nothing, keeps the draft, and the draft can be fixed", async () => {
		await call(sara, "add_to_draft", { customer: "Bilal Store", items: [{ product: "Rice", total_quantity: 1 }] });
		const refused = await call(sara, "submit_draft");
		expect(refused.result?.isError).toBe(true);
		expect(textOf(refused)).toContain("Basmati Rice 5kg"); // suggests real products
		expect(textOf(refused)).toContain("Nothing was saved");
		expect((await diaryOf(sara).view()).draft).toMatchObject({ submitting: false, items: [line("Rice", 1)] });

		await call(sara, "add_to_draft", { items: [{ product: "Rice", total_quantity: 0 }, { product: "Basmati Rice 5kg", total_quantity: 1 }] });
		expect((await call(sara, "submit_draft")).result?.structuredContent).toMatchObject({ order_no: "SO-1079" });
	});

	it("saved in Neon but the draft was not cleared: submitting again gives the same order", async () => {
		await call(sara, "add_to_draft", { customer: "Bilal Store", items: [{ product: "Black Tea 500g", total_quantity: 4 }] });
		const before = (await diaryOf(sara).view()).draft!;
		const first = await call(sara, "submit_draft");
		// Put the diary back to the moment before it heard that the order was saved.
		await runInDurableObject(diaryOf(sara), (_diary: UserState, state) => state.storage.kv.put("draft", { ...before, submitting: true }));

		const blocked = await call(sara, "add_to_draft", { items: [{ product: "Black Tea 500g", total_quantity: 9 }] });
		expect(textOf(blocked)).toContain("submit_draft again");
		const second = await call(sara, "submit_draft");
		expect(second.result?.structuredContent).toEqual(first.result?.structuredContent);
		expect((await orders(sara)).filter((order) => order.draft_id === before.id)).toHaveLength(1);
		expect((await diaryOf(sara).view()).draft).toBeNull();
	});

	it("two submits at the same moment make one order", async () => {
		await call(sara, "add_to_draft", { customer: "Bilal Store", items: [{ product: "Black Tea 500g", total_quantity: 1 }] });
		const { id } = (await diaryOf(sara).view()).draft!;
		await Promise.all([call(sara, "submit_draft"), call(sara, "submit_draft")]);
		expect((await orders(sara)).filter((order) => order.draft_id === id)).toHaveLength(1);
	});

	it("bad calls are refused and change nothing", async () => {
		await call(sara, "clear_draft");
		const tea = { product: "Black Tea 500g", total_quantity: 1 };
		for (const args of [{}, { items: [tea, { ...tea, product: "black tea 500G" }] }, { items: [{ ...tea, total_quantity: -1 }] }, { items: [{ ...tea, total_quantity: 1.5 }] }]) {
			const reply = await call(sara, "add_to_draft", args);
			expect(reply.error !== undefined || reply.result?.isError === true, JSON.stringify(args)).toBe(true);
		}
		expect((await diaryOf(sara).view()).draft).toBeNull();
	});

	it("tenant isolation: Omar sees, submits and clears only his own draft", async () => {
		await call(sara, "add_to_draft", { customer: "Bilal Store", items: [{ product: "Basmati Rice 5kg", total_quantity: 7 }] });
		// Naming Sara in the call changes nothing: the server never reads it.
		const view = await call(omar, "view_draft", { userId: sara.userId, orgId: sara.orgId });
		expect(JSON.stringify(view)).not.toMatch(/Bilal|Basmati/);
		expect((await call(omar, "submit_draft")).result?.isError).toBe(true);
		await call(omar, "clear_draft");
		expect((await diaryOf(sara).view()).draft?.items).toEqual([line("Basmati Rice 5kg", 7)]);

		// Sara's own words in Omar's draft still find nothing in his company.
		await call(omar, "add_to_draft", { customer: "Bilal Store", items: [{ product: "Basmati Rice 5kg", total_quantity: 1 }] });
		expect(textOf(await call(omar, "submit_draft"))).toContain("(none yet)");
		expect((await loadTenant(env, omar)).ok).toBe(true);
	});
});
