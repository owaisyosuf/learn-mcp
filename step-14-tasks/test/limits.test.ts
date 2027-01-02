// The rate limit on tools that write, and the alarm that clears an old draft.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../src/db.ts";
import { DRAFT_LIFETIME_MS, type UserState, userState, WRITE_LIMIT, WRITE_WINDOW_MS } from "../src/user-state.ts";
import { NOTHING_SAVED } from "../src/widget-data.ts";
import { connectTestUser, type TestUser } from "./auth-helpers.ts";
import { call, removeCompanies, send, textOf } from "./mcp-helpers.ts";

type Diary = DurableObjectStub<UserState>;
const diaryOf = (orgId: string, userId = "ali") => userState(env, { orgId, userId });
// Tests can't wait a minute or a day, so they write the past into the diary instead.
const setCalls = (diary: Diary, times: number[]) =>
	runInDurableObject(diary, (_object: UserState, state) => state.storage.kv.put("write_calls", times));
const alarmOf = (diary: Diary) => runInDurableObject(diary, (_object: UserState, state) => state.storage.getAlarm());
const makeOlder = (diary: Diary, ms: number) =>
	runInDurableObject(diary, (_object: UserState, state) => {
		const draft = state.storage.kv.get<{ touched_at: number }>("draft")!;
		state.storage.kv.put("draft", { ...draft, touched_at: draft.touched_at - ms });
	});

describe("the limit", () => {
	it("of 25 calls at the same moment, exactly 20 get through", async () => {
		const diary = diaryOf("limit-burst");
		const answers = await Promise.all(Array.from({ length: 25 }, () => diary.takeWriteCall()));
		expect(answers.filter((answer) => answer.allowed)).toHaveLength(WRITE_LIMIT);
		for (const { retry_after_seconds } of answers.filter((answer) => !answer.allowed)) {
			expect(retry_after_seconds).toBeGreaterThan(0);
			expect(retry_after_seconds).toBeLessThanOrEqual(60);
		}
	});

	it("counts any 60 seconds, not clock minutes, and says when the next place comes free", async () => {
		const diary = diaryOf("limit-window");
		const now = Date.now();
		// One call 45 seconds ago, the other 19 just now: the first place is free in 15 seconds.
		await setCalls(diary, [now - 45_000, ...Array.from({ length: WRITE_LIMIT - 1 }, () => now)]);
		const refused = await diary.takeWriteCall();
		expect(refused.allowed).toBe(false);
		expect(refused.retry_after_seconds).toBeGreaterThanOrEqual(10);
		expect(refused.retry_after_seconds).toBeLessThanOrEqual(15);
		// The oldest is a minute old: one place, and only one.
		await setCalls(diary, [now - WRITE_WINDOW_MS, ...Array.from({ length: WRITE_LIMIT - 1 }, () => now)]);
		expect((await diary.takeWriteCall()).allowed).toBe(true);
		expect((await diary.takeWriteCall()).allowed).toBe(false);
	});

	it("one user's calls never use up another's, nor their own in another company", async () => {
		await setCalls(diaryOf("limit-a"), Array.from({ length: WRITE_LIMIT }, () => Date.now()));
		expect((await diaryOf("limit-a").takeWriteCall()).allowed).toBe(false);
		expect((await diaryOf("limit-a", "hina").takeWriteCall()).allowed).toBe(true);
		expect((await diaryOf("limit-b").takeWriteCall()).allowed).toBe(true);
	});
});

describe("the alarm", () => {
	const line = { product: "Rice", quantity: 10 };

	it("is set 24 hours after the last change, and goes away with the draft", async () => {
		const diary = diaryOf("alarm-set");
		await diary.change({ customer: null, items: [line] });
		const alarm = await alarmOf(diary);
		expect(Math.abs(alarm! - Date.now() - DRAFT_LIFETIME_MS)).toBeLessThan(60_000);
		await diary.clear();
		expect(await alarmOf(diary)).toBeNull();
	});

	it("clears a draft nobody touched for 24 hours", async () => {
		const diary = diaryOf("alarm-old");
		await diary.change({ customer: null, items: [line] });
		await makeOlder(diary, DRAFT_LIFETIME_MS);
		expect(await runDurableObjectAlarm(diary)).toBe(true);
		expect((await diary.view()).draft).toBeNull();
	});

	it("leaves a newer draft alone, and sets itself again", async () => {
		const diary = diaryOf("alarm-early");
		await diary.change({ customer: null, items: [line] });
		await makeOlder(diary, DRAFT_LIFETIME_MS - 60_000); // one minute left
		expect(await runDurableObjectAlarm(diary)).toBe(true);
		expect((await diary.view()).draft?.items).toEqual([line]);
		expect(await alarmOf(diary)).toBeGreaterThan(Date.now());
	});
});

describe.skipIf(env.OWNER_DATABASE_URL === "")("the limit in the tools", () => {
	let user: TestUser;
	beforeAll(async () => {
		user = await connectTestUser("busy.limits@example.com");
	});
	afterAll(async () => {
		if (user) await removeCompanies([user.orgId]);
	});

	it("every tool that writes is refused over the limit, and every tool that reads still works", async () => {
		// Good arguments, so it is the limit that refuses the call and nothing else.
		const writes: Record<string, Record<string, unknown>> = {
			create_order: { customer: "Bilal Store", items: [{ product: "Black Tea 500g", quantity: 1 }] },
			bulk_import_orders: { csv: "order_date,customer_email,product,quantity,unit_price\n2025-01-05,a@example.com,Black Tea 500g,1,900" },
			generate_sales_report: { from_month: "2026-01", to_month: "2026-12" },
			start_sales_report: { year: 2026 },
			approve_report: { run_id: "no-such-run" },
			add_to_draft: { items: [{ product: "Black Tea 500g", total_quantity: 1 }] },
			clear_draft: {},
			submit_draft: {},
			add_policy_document: { document: "hours.md", text: "# Hours\n1. Open on Sunday." },
			update_company_settings: { currency: "AED" },
			update_company_playbook: { monthly_sales_target: 1 },
			invite_member: { email: "someone.limits@example.com" },
			remove_member: { email: "someone.limits@example.com" },
		};
		const { result } = (await send(user, "tools/list", {})) as { result: { tools: { name: string; annotations: { readOnlyHint: boolean } }[] } };
		// A new tool that writes must be added here, and so must check the limit.
		expect(result.tools.filter((tool) => !tool.annotations.readOnlyHint).map((tool) => tool.name).sort()).toEqual(Object.keys(writes).sort());

		await setCalls(userState(env, user), Array.from({ length: WRITE_LIMIT }, () => Date.now()));
		const [replies, view] = await Promise.all([
			Promise.all(Object.entries(writes).map(async ([tool, args]) => [tool, await call(user, tool, args)] as const)),
			call(user, "view_draft"),
		]);
		for (const [tool, reply] of replies) {
			expect(reply.result?.isError, tool).toBe(true);
			expect(textOf(reply), tool).toMatch(/at most 20 a minute\. Wait \d+ seconds/);
			// The order form offers "try again" only after an error that ends like this.
			expect(textOf(reply).endsWith(NOTHING_SAVED), tool).toBe(true);
		}
		expect(view.result?.isError).toBeFalsy();
		// Nothing happened: no draft, and no settings in the database.
		expect((await userState(env, user).view()).draft).toBeNull();
		const { rows } = await withDb(env.OWNER_DATABASE_URL, (db) => db.query("SELECT 1 FROM company_settings WHERE org_id = $1", [user.orgId]));
		expect(rows).toEqual([]);
	});

	it("through /mcp too: of 25 calls at the same moment, 20 are done", async () => {
		await setCalls(userState(env, user), []);
		const replies = await Promise.all(Array.from({ length: 25 }, () => call(user, "clear_draft")));
		expect(replies.filter((reply) => !reply.result?.isError)).toHaveLength(WRITE_LIMIT);
		expect(replies.filter((reply) => textOf(reply).includes("Too many changes"))).toHaveLength(5);
	});
});
