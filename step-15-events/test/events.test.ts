// The outbox: an order and its event are saved together, the target is announced once, and an event
// that could not be sent waits and goes out later.
import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { copyDemoData } from "../db/seed-demo.ts";
import { forTenant, withDb } from "../src/db.ts";
import { type EventMessage, publishWaiting, type RecentEvents } from "../src/events.ts";
import { createOrder } from "../src/orders.ts";
import { connectTestUser, type TestUser } from "./auth-helpers.ts";
import { csvOf, deliver, good, start } from "./import-helpers.ts";
import { call, removeCompanies, textOf } from "./mcp-helpers.ts";

const PRODUCT = "Basmati Rice 5kg";
const orderOf = (quantity: number) => ({ customer: "Bilal Store", items: [{ product: PRODUCT, quantity }] });

describe.skipIf(env.OWNER_DATABASE_URL === "")("events", () => {
	let sana: TestUser; // orders and sending
	let tariq: TestUser; // the target
	let uzma: TestUser; // another company, with nothing in it
	const inDb = <T>(user: TestUser, work: (db: Client) => Promise<T>) => forTenant({ connectionString: env.HYPERDRIVE.connectionString, orgId: user.orgId }, work);
	const save = (user: TestUser, quantity: number, draftId: string | null = null) => inDb(user, (db) => createOrder(db, user.orgId, user.userId, orderOf(quantity), draftId));
	const recent = async (user: TestUser, args: Record<string, unknown> = {}) =>
		(await call(user, "list_recent_events", args)).result?.structuredContent as RecentEvents;
	const linesOf = (user: TestUser) =>
		withDb(env.OWNER_DATABASE_URL, async (db) =>
			(await db.query<{ position: string; name: string; data: Record<string, unknown>; sent: boolean }>(
				"SELECT position, name, data, published_at IS NOT NULL AS sent FROM events WHERE org_id = $1 ORDER BY position", [user.orgId],
			)).rows,
		);
	const setTarget = (amount: number | null) => call(tariq, "update_company_playbook", { monthly_sales_target: amount });
	// A queue that only remembers what it was given.
	const fakeQueue = () => {
		const sent: EventMessage[] = [];
		return { sent, queue: { sendBatch: async (messages: Iterable<MessageSendRequest<EventMessage>>) => (sent.push(...Array.from(messages, (m) => m.body)), undefined as never) } };
	};

	beforeAll(async () => {
		[sana, tariq, uzma] = await Promise.all([connectTestUser("sana.events@example.com"), connectTestUser("tariq.events@example.com"), connectTestUser("uzma.events@example.com")]);
		await Promise.all([sana, tariq].map((user) => withDb(env.OWNER_DATABASE_URL, (db) => copyDemoData(db, user.orgId))));
	});
	afterAll(async () => {
		if (sana && tariq && uzma) await removeCompanies([sana.orgId, tariq.orgId, uzma.orgId]);
	});

	it("create_order makes one event, small and without personal details, and sends it by itself", async () => {
		const order = (await call(sana, "create_order", orderOf(2))).result!.structuredContent!;
		const { events } = await recent(sana);
		expect(events).toEqual([
			{
				event_id: expect.stringMatching(/^evt_[0-9a-f-]{36}$/), name: "order.created", occurred_at: expect.stringMatching(/Z$/),
				data: { order_no: order.order_no, customer: "Bilal Store", total: order.total, currency: "PKR" },
			},
		]);
		await vi.waitFor(async () => expect((await linesOf(sana)).map((line) => line.sent)).toEqual([true]), { timeout: 20_000, interval: 1000 });
	});

	it("a draft submitted twice is one order, so one event", async () => {
		const before = (await linesOf(sana)).length;
		const draft = crypto.randomUUID();
		const [first, second] = [await save(sana, 1, draft), await save(sana, 1, draft)];
		expect(second.order_no).toBe(first.order_no);
		expect(await linesOf(sana)).toHaveLength(before + 1);
	});

	it("saved together or not at all: an undone order has no event, and no event means no order", async () => {
		const count = () => withDb(env.OWNER_DATABASE_URL, async (db) =>
			(await db.query("SELECT (SELECT count(*) FROM orders WHERE org_id = $1)::int AS orders, (SELECT count(*) FROM events WHERE org_id = $1)::int AS events", [sana.orgId])).rows[0]);
		const before = await count();
		await expect(inDb(sana, async (db) => {
			await createOrder(db, sana.orgId, sana.userId, orderOf(1));
			throw new Error("the connection broke");
		})).rejects.toThrow("the connection broke");
		await expect(inDb(sana, (db) => {
			const broken = { query: (sql: string, params?: unknown[]) => (sql.includes("INSERT INTO events") ? Promise.reject(new Error("no event")) : db.query(sql, params)) } as unknown as Client;
			return createOrder(broken, sana.orgId, sana.userId, orderOf(1));
		})).rejects.toThrow("no event");
		expect(await count()).toEqual(before);
	});

	it("a queue that is down: the events wait, and all go out later, each once", async () => {
		const db = <T>(work: (client: Client) => Promise<T>) => inDb(sana, work);
		await publishWaiting(db, fakeQueue().queue, sana.orgId); // the ones from the tests above
		await Promise.all([save(sana, 3), save(sana, 4)]);
		const down = { sendBatch: () => Promise.reject(new Error("queue down")) };
		await expect(publishWaiting(db, down, sana.orgId)).rejects.toThrow("queue down");

		const { sent, queue } = fakeQueue();
		expect((await Promise.all([publishWaiting(db, queue, sana.orgId), publishWaiting(db, queue, sana.orgId)])).reduce((a, b) => a + b)).toBe(2);
		expect(new Set(sent.map((message) => "eventId" in message && message.eventId)).size).toBe(2);
		// Only whose event and which one: no order, no name, no role.
		expect(sent[0]).toEqual({ envelope: { orgId: sana.orgId, userId: sana.userId, requestId: expect.any(String) }, eventId: expect.stringMatching(/^evt_/) });
		expect(await publishWaiting(db, queue, sana.orgId)).toBe(0);
	});

	it("the target: nothing below it, and one event for it, also when orders arrive at the same moment", async () => {
		const price = (await save(tariq, 1)).total; // no target yet
		await setTarget(price * 4);
		await save(tariq, 1);
		const reached = async () => (await linesOf(tariq)).filter((line) => line.name === "sales.threshold_reached").map((line) => line.data);
		expect(await reached()).toEqual([]);
		await Promise.all([save(tariq, 2), save(tariq, 2), save(tariq, 2)]);
		const month = (await recent(tariq, { limit: 1 })).events[0]!.occurred_at.slice(0, 4);
		expect(await reached()).toEqual([{ month: expect.stringMatching(new RegExp(`^${month}-`)), total: price * 4, threshold: price * 4, currency: "PKR" }]);

		// A new, higher target is a new thing to reach.
		await setTarget(price * 9);
		await save(tariq, 1);
		expect(await reached()).toHaveLength(2);
		// Every position is used once, in order.
		const positions = (await linesOf(tariq)).map((line) => Number(line.position));
		expect(positions).toEqual(positions.map((_, i) => i + 1));
		// No target, or 0, is never reached.
		await setTarget(0);
		await save(tariq, 1);
		expect(await reached()).toHaveLength(2);
		await setTarget(null);
	});

	it("imported orders are old ones: no event", async () => {
		const before = (await linesOf(tariq)).length;
		const { messages } = await start(tariq, csvOf(good(3), good(4)));
		await deliver(messages);
		expect(await linesOf(tariq)).toHaveLength(before);
	});

	it("list_recent_events filters and says when there are more", async () => {
		const only = await recent(tariq, { name: "sales.threshold_reached" });
		expect(only.events.map((event) => event.name)).toEqual(["sales.threshold_reached", "sales.threshold_reached"]);
		expect(await recent(tariq, { limit: 1 })).toMatchObject({ more_events: true, events: [{ name: "order.created" }] });
		expect(textOf(await call(tariq, "list_recent_events", { name: "sales.threshold_reached" }))).toContain("reached the target of");
	});

	it("another company sees and sends none of them, and nobody can rewrite one", async () => {
		expect((await recent(uzma, { hours: 744 })).events).toEqual([]);
		const { sent, queue } = fakeQueue();
		await save(sana, 1);
		// Even when the wrong company is named in the query, row-level security has the last word.
		expect(await publishWaiting((work) => inDb(uzma, work), queue, sana.orgId)).toBe(0);
		expect(sent).toEqual([]);
		const insert = "INSERT INTO events (org_id, position, name, happened_once, data, caused_by) VALUES ($1, 900, 'order.created', 'forged', '{}', 'x')";
		await expect(inDb(uzma, (db) => db.query(insert, [sana.orgId]))).rejects.toThrow("row-level security");
		await expect(inDb(sana, (db) => db.query("UPDATE events SET data = '{}'"))).rejects.toThrow("permission denied");
		await expect(inDb(sana, (db) => db.query("DELETE FROM events"))).rejects.toThrow("permission denied");
	});
});
