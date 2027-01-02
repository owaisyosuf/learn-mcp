// Events from a saved order to the people who wait for them: subscribing, polling and sending, each
// company on its own, a user who leaves while an event is on its way, and the same event twice.
import { createExecutionContext, createMessageBatch, getQueueResult, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { copyDemoData } from "../db/seed-demo.ts";
import { forTenant, withDb } from "../src/db.ts";
import { consumeEvents, sweepAllCompanies } from "../src/event-consumer.ts";
import { EVENTS_EXTENSION, MAX_LIFETIME } from "../src/event-protocol.ts";
import { type EventMessage, publishWaiting } from "../src/events.ts";
import { createOrder } from "../src/orders.ts";
import { MAX_SUBSCRIPTIONS, type UserState, userState } from "../src/user-state.ts";
import { connectTestUser, type TestUser } from "./auth-helpers.ts";
import { setRole } from "./import-helpers.ts";
import { call, removeCompanies, send } from "./mcp-helpers.ts";
import { H1, TASKS, type Reply } from "./task-helpers.ts";
import { OTHER_SECRET, pretendInternet, SECRET } from "./webhook-helpers.ts";

const QUEUE = "learn-mcp-step-15-events";
const PRODUCT = "Basmati Rice 5kg";

describe.skipIf(env.OWNER_DATABASE_URL === "")("sending events", () => {
	let sana: TestUser;
	let bilal: TestUser; // joins Sana's company
	let omar: TestUser; // another company
	let net: ReturnType<typeof pretendInternet>;

	const inDb = (user: TestUser) => <T>(work: Parameters<typeof forTenant<T>>[1]) => forTenant({ connectionString: env.HYPERDRIVE.connectionString, orgId: user.orgId }, work);
	const order = (user: TestUser, quantity = 1) =>
		inDb(user)((db) => createOrder(db, user.orgId, user.userId, { customer: "Bilal Store", items: [{ product: PRODUCT, quantity }] }, null));
	const hook = (name: string) => `https://${name}.test-receiver.com/hook`;
	const request = (user: TestUser, method: string, params: Record<string, unknown> = {}) => send(user, `events/${method}`, params) as Promise<Reply>;
	const subscribe = (user: TestUser, url: string, more: Record<string, unknown> = {}, secret = SECRET) =>
		request(user, "subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url, secret }, cursor: null, ...more });
	const poll = (user: TestUser, cursor: string | null, more: Record<string, unknown> = {}) => request(user, "poll", { name: "order.created", cursor, ...more });
	const diary = (user: TestUser) => userState(env, user);

	// A queue that only remembers, and a consumer that uses it.
	const fakeQueue = () => {
		const sent: EventMessage[] = [];
		return { sent, sendBatch: async (messages: Iterable<MessageSendRequest<EventMessage>>) => (sent.push(...Array.from(messages, (m) => m.body)), undefined as never) };
	};
	const consume = async (messages: unknown[], { queue = QUEUE, attempts = 1 } = {}) => {
		const EVENTS = fakeQueue();
		const batch = createMessageBatch(queue, messages.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts, body })));
		await consumeEvents(batch, { ...env, EVENTS } as unknown as Parameters<typeof consumeEvents>[1]);
		return { next: EVENTS.sent, result: await getQueueResult(batch, createExecutionContext()) };
	};
	// The waiting events of a company, as the messages that announce them.
	const announced = async (user: TestUser) => {
		const queue = fakeQueue();
		await publishWaiting(inDb(user), queue, user.orgId);
		return queue.sent;
	};
	// A new order, up to the messages "send this event to this subscription".
	const orderToSend = async (user: TestUser) => {
		const { order_no } = await order(user);
		const messages = await announced(user);
		return { order_no, messages, deliveries: (await consume(messages)).next };
	};
	const join = (user: TestUser, company: TestUser) =>
		env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?1, ?2, ?3, 'member', ?4)")
			.bind(crypto.randomUUID(), company.orgId, user.userId, new Date().toISOString()).run();
	const leave = (user: TestUser, company: TestUser) =>
		env.AUTH_DB.prepare("DELETE FROM member WHERE organizationId = ?1 AND userId = ?2").bind(company.orgId, user.userId).run();

	beforeAll(async () => {
		[sana, bilal, omar] = await Promise.all([connectTestUser("sana.hooks@example.com"), connectTestUser("bilal.hooks@example.com"), connectTestUser("omar.hooks@example.com")]);
		await Promise.all([sana, omar].map((user) => withDb(env.OWNER_DATABASE_URL, (db) => copyDemoData(db, user.orgId))));
	});
	afterAll(async () => {
		if (sana && bilal && omar) await removeCompanies([sana.orgId, bilal.orgId, omar.orgId]);
	});
	beforeEach(() => void (net = pretendInternet()));
	afterEach(async () => {
		net.stop();
		await Promise.all([diary(sana), diary(omar), diary({ ...bilal, orgId: sana.orgId })].map((one) => one.dropSubscriptions()));
	});

	it("says that it has events, and describes both", async () => {
		const { result } = (await send(sana, "server/discover", {})) as { result: { capabilities: Record<string, unknown> } };
		expect(result.capabilities).toMatchObject({ events: {}, extensions: { [EVENTS_EXTENSION]: {} } });
		const events = (await request(sana, "list")).result!.events as Record<string, unknown>[];
		expect(events.map((event) => event.name)).toEqual(["order.created", "sales.threshold_reached"]);
		for (const event of events) {
			expect(event).toMatchObject({
				delivery: ["webhook", "poll"], description: expect.any(String),
				inputSchema: { type: "object", additionalProperties: false }, payloadSchema: { type: "object", properties: expect.any(Object) },
			});
		}
	});

	it("an order reaches the address: confirmed first, signed, and no more than the event", async () => {
		const { result } = await subscribe(sana, hook("sana"));
		expect(result).toMatchObject({ id: expect.stringMatching(/^sub_[0-9a-f]{32}$/), cursor: null, truncated: false });
		expect(Date.parse(result!.refreshBefore as string) - Date.now()).toBeLessThanOrEqual(MAX_LIFETIME);
		expect(net.received.map((one) => one.body.type)).toEqual(["verification"]);

		const { order_no, messages, deliveries } = await orderToSend(sana);
		expect(deliveries).toEqual([{ envelope: { orgId: sana.orgId, userId: sana.userId, requestId: expect.any(String) }, eventId: (messages[0] as { eventId: string }).eventId, subscriptionId: result!.id }]);
		expect((await consume(deliveries)).result.explicitAcks).toEqual(["m0"]);
		const [got, ...others] = net.events();
		expect(others).toEqual([]);
		expect(got!.signedWith(SECRET)).toBe(true);
		expect(got!.subscription).toBe(result!.id);
		expect(got!.id).toBe(got!.body.eventId);
		expect(got!.body).toEqual({
			eventId: expect.stringMatching(/^evt_/), name: "order.created", timestamp: expect.stringMatching(/Z$/), cursor: null,
			data: { order_no, customer: "Bilal Store", total: expect.any(Number), currency: "PKR" },
		});
	});

	it("the same event twice: a second copy is not sent, and the ID is the same when it is", async () => {
		await subscribe(sana, hook("sana"));
		const { messages, deliveries } = await orderToSend(sana);
		// Both kinds of message delivered twice by the queue.
		const again = (await consume(messages)).next;
		expect(again).toEqual(deliveries);
		await consume(deliveries);
		await consume([...again, ...deliveries]);
		expect(net.events()).toHaveLength(1);

		// The receiver got it, but its answer was lost: the copy it gets is recognised by the ID.
		const next = (await orderToSend(sana)).deliveries;
		net.answers.set("sana.test-receiver.com", () => new Response(null, { status: 503 }));
		expect((await consume(next, { attempts: 2 })).result.retryMessages).toEqual([{ msgId: "m0" }]);
		net.answers.delete("sana.test-receiver.com");
		await consume(next, { attempts: 3 });
		const [, first, copy] = net.events();
		expect(copy!.body).toEqual(first!.body);
		expect(copy!.id).toBe(first!.id);
	});

	it("another company hears nothing, and can't be made to", async () => {
		await subscribe(sana, hook("sana"));
		const omars = (await subscribe(omar, hook("omar"))).result!.id as string;
		const { messages, deliveries } = await orderToSend(sana);
		const { eventId } = messages[0] as { eventId: string };
		// Mixed-up messages: Omar's company with Sana's event, in both kinds.
		const envelope = { orgId: omar.orgId, userId: omar.userId, requestId: "r" };
		expect((await consume([{ envelope, eventId }])).next).toEqual([]);
		await consume([{ envelope, eventId, subscriptionId: omars }, { ...deliveries[0], subscriptionId: omars }]);
		expect(net.events()).toEqual([]);
		await consume(deliveries);
		expect(net.events().map((one) => one.url)).toEqual([hook("sana")]);

		// Polling: the same bookmark only ever opens the caller's own company.
		const sanas = (await poll(sana, "p0")).result!.events as { eventId: string }[];
		expect(sanas.map((event) => event.eventId)).toContain(eventId);
		expect((await poll(omar, "p0")).result!.events).toEqual([]);
	});

	it("the same address and event in two companies are two subscriptions, and one can't stop the other's", async () => {
		const [mine, theirs] = [await subscribe(sana, hook("shared")), await subscribe(omar, hook("shared"), {}, OTHER_SECRET)];
		expect(mine.result!.id).not.toBe(theirs.result!.id);
		// Omar had to confirm the address too.
		expect(net.received).toHaveLength(2);
		await request(omar, "unsubscribe", { name: "order.created", arguments: {}, delivery: { url: hook("shared") } });
		expect(await diary(sana).subscriptions()).toHaveLength(1);
		expect(await diary(omar).subscriptions()).toHaveLength(0);
	});

	it("a member who is removed while an event is on its way doesn't get it; a demoted admin still does", async () => {
		const inSanas = { ...bilal, orgId: sana.orgId };
		await join(bilal, sana);
		try {
			await diary(inSanas).subscribe({ id: "sub_bilal", name: "order.created", url: hook("bilal"), secret: SECRET, verified_at: Date.now(), expires_at: Date.now() + 60_000 });
			await subscribe(sana, hook("sana"));
			const { deliveries } = await orderToSend(sana);
			expect(deliveries).toHaveLength(2);
			await leave(bilal, sana);
			await setRole(sana, "member");
			expect((await consume(deliveries)).result.explicitAcks).toHaveLength(2);
			expect(net.events().map((one) => one.url)).toEqual([hook("sana")]);
			// His address and secret are gone too.
			expect(await runInDurableObject(diary(inSanas), (_object: UserState, state) => Array.from(state.storage.kv.list()).length)).toBe(0);
			expect((await orderToSend(sana)).deliveries).toHaveLength(1);
		} finally {
			await leave(bilal, sana);
			await setRole(sana, "admin");
		}
	});

	it("one receiver that is down doesn't hold up the others, and is given up at last", async () => {
		await Promise.all([subscribe(sana, hook("up")), subscribe(sana, hook("down"))]);
		const { deliveries } = await orderToSend(sana);
		net.answers.set("down.test-receiver.com", () => new Response(null, { status: 500 }));
		const { result } = await consume(deliveries);
		expect([result.explicitAcks.length, result.retryMessages.length]).toEqual([1, 1]);
		expect(net.events(hook("up"))).toHaveLength(1);
		const sentBefore = net.events().length;
		expect((await consume(deliveries, { queue: `${QUEUE}-dlq` })).result.explicitAcks).toHaveLength(2);
		expect(net.events()).toHaveLength(sentBefore);
	});

	it("when our own side fails, the message is kept, also in the dead-letter queue", async () => {
		await subscribe(sana, hook("sana"));
		await order(sana);
		const messages = await announced(sana);
		const broken = { ...env, HYPERDRIVE: { connectionString: "postgresql://x:x@127.0.0.1:1/x" }, EVENTS: fakeQueue() };
		const batch = createMessageBatch(`${QUEUE}-dlq`, messages.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts: 1, body })));
		await consumeEvents(batch, broken as unknown as Parameters<typeof consumeEvents>[1]);
		expect((await getQueueResult(batch, createExecutionContext())).retryMessages).toEqual(messages.map((_, i) => ({ msgId: `m${i}` })));
		expect((await consume([{ eventId: "evt_x" }, "nonsense"])).result.explicitAcks).toHaveLength(2);
	});

	it("the hourly check finds an event that never reached the queue, company by company", async () => {
		await Promise.all([order(sana), order(omar)]);
		const EVENTS = fakeQueue();
		await sweepAllCompanies({ AUTH_DB: env.AUTH_DB, EVENTS } as unknown as Parameters<typeof sweepAllCompanies>[0]);
		const mine = EVENTS.sent.filter((message) => message.envelope.orgId === sana.orgId);
		expect(mine).toEqual([{ envelope: { orgId: sana.orgId, userId: "service:event-sweeper", requestId: expect.any(String) }, sweep: true }]);
		const found = (await consume(mine)).next;
		expect(found.length).toBeGreaterThan(0);
		expect(found.every((message) => message.envelope.orgId === sana.orgId && "eventId" in message)).toBe(true);
		expect((await consume(mine)).next).toEqual([]);
		expect((await announced(omar)).length).toBeGreaterThan(0); // Omar's still waits for his own message
	});

	it("subscribing again is one subscription, without a new challenge; a new secret signs beside the old one", async () => {
		const first = await subscribe(sana, hook("sana"), { ttlMs: 600_000 });
		const second = await subscribe(sana, hook("sana"), { ttlMs: null }, OTHER_SECRET);
		expect(second.result!.id).toBe(first.result!.id);
		expect(await diary(sana).subscriptions()).toHaveLength(1);
		expect(net.received).toHaveLength(1);
		expect(Date.parse(first.result!.refreshBefore as string) - Date.now()).toBeLessThanOrEqual(600_000);
		// "For ever" gets an end, and "a second" gets five minutes.
		expect(Date.parse(second.result!.refreshBefore as string) - Date.now()).toBeLessThanOrEqual(MAX_LIFETIME);
		const short = await subscribe(sana, hook("sana"), { ttlMs: 1000 }, OTHER_SECRET);
		expect(Date.parse(short.result!.refreshBefore as string) - Date.now()).toBeGreaterThan(200_000);
		await consume((await orderToSend(sana)).deliveries);
		const [got] = net.events();
		expect([got!.signedWith(SECRET), got!.signedWith(OTHER_SECRET)]).toEqual([true, true]);
	});

	it("unsubscribe stops it at once, and twice is fine", async () => {
		await subscribe(sana, hook("sana"));
		const { deliveries } = await orderToSend(sana);
		const stop = () => request(sana, "unsubscribe", { name: "order.created", arguments: {}, delivery: { url: hook("sana") } });
		expect((await stop()).error).toBeUndefined();
		expect((await stop()).error).toBeUndefined();
		await consume(deliveries);
		expect(net.events()).toEqual([]);
	});

	it("a subscription ends by itself, and the alarm removes its secret but not a fresh draft", async () => {
		const mine = diary({ ...sana, userId: "ends" });
		await mine.change({ customer: "Bilal Store", items: [] });
		await mine.subscribe({ id: "sub_old", name: "order.created", url: hook("sana"), secret: SECRET, verified_at: Date.now(), expires_at: Date.now() - 1 });
		expect(await mine.subscriptions()).toEqual([]);
		expect(await mine.targetFor("sub_old", "order.created", "evt_1")).toBeNull();
		await runDurableObjectAlarm(mine);
		await runInDurableObject(mine, async (object: UserState, state) => {
			expect(JSON.stringify(Array.from(state.storage.kv.list()))).not.toContain(SECRET);
			expect(object.view().draft?.customer).toBe("Bilal Store");
			expect(await state.storage.getAlarm()).toBeGreaterThan(Date.now());
		});
	});

	it("refuses what it can't serve, and says why", async () => {
		const code = async (reply: Promise<Reply>) => (await reply).error?.code;
		const delivery = { mode: "webhook", url: hook("sana"), secret: SECRET };
		expect(await code(subscribe(sana, hook("sana"), { name: "order.deleted" }))).toBe(-32023);
		expect(await code(subscribe(sana, hook("sana"), { arguments: { orgId: omar.orgId } }))).toBe(-32602);
		expect(await code(subscribe(sana, hook("sana"), {}, "whsec_short"))).toBe(-32602);
		expect(await code(subscribe(sana, "http://sana.test-receiver.com/"))).toBe(-32602);
		expect(await code(subscribe(sana, "https://169.254.169.254/"))).toBe(-32602);
		expect(await code(subscribe(sana, hook("sana"), { delivery: { ...delivery, mode: "push" } }))).toBe(-32026);
		expect(net.received).toEqual([]);
		net.answers.set("sana.test-receiver.com", () => new Response("no"));
		expect((await subscribe(sana, hook("sana"))).error).toMatchObject({ code: -32015, data: { reason: "challenge_failed" } });
		expect(await diary(sana).subscriptions()).toEqual([]);

		const full = diary({ ...sana, userId: "full" });
		const add = (id: string) => full.subscribe({ id, name: "order.created", url: hook("sana"), secret: SECRET, verified_at: Date.now(), expires_at: Date.now() + 60_000 });
		for (let i = 0; i < MAX_SUBSCRIPTIONS; i++) expect(await add(`sub_${i}`)).toBe(true);
		expect(await add("sub_more")).toBe(false);
		expect(await add("sub_0")).toBe(true); // the same one again is no new one
	});

	it("poll: from now on, in order, page by page, and it says when something was skipped", async () => {
		const start = (await poll(sana, null)).result!;
		expect(start).toMatchObject({ events: [], truncated: false, hasMore: false, nextPollMs: 60_000, cursor: expect.any(String) });
		const made = [await order(sana), await order(sana), await order(sana)].map((one) => one.order_no);
		const numbers = (reply: Reply) => (reply.result!.events as { data: { order_no: string } }[]).map((event) => event.data.order_no);

		const page = await poll(sana, start.cursor as string, { maxEvents: 2 });
		expect([numbers(page), page.result!.hasMore]).toEqual([made.slice(0, 2), true]);
		const rest = await poll(sana, page.result!.cursor as string);
		expect([numbers(rest), rest.result!.hasMore]).toEqual([made.slice(2), false]);
		expect(numbers(await poll(sana, rest.result!.cursor as string))).toEqual([]);
		// The other kind of event isn't mixed in, and its bookmark moves on too.
		const other = (await poll(sana, start.cursor as string, { name: "sales.threshold_reached" })).result!;
		expect([other.events, other.cursor]).toEqual([[], rest.result!.cursor]);

		expect((await poll(sana, start.cursor as string, { maxAgeMs: 0 })).result).toMatchObject({ events: [], truncated: true });
		for (const strange of ["p999999", "x", "p1; DROP TABLE events"]) {
			expect((await poll(sana, strange)).result).toMatchObject({ events: [], truncated: true, cursor: rest.result!.cursor });
		}
	});

	it("the example flow: the target is reached, and the event is enough to start the report task", async () => {
		const before = (await poll(omar, null, { name: "sales.threshold_reached" })).result!.cursor as string;
		const { total } = await order(omar);
		await call(omar, "update_company_playbook", { monthly_sales_target: total * 2 });
		await order(omar);
		const [event] = (await poll(omar, before, { name: "sales.threshold_reached" })).result!.events as { data: { month: string; total: number } }[];
		expect(event!.data.total).toBeGreaterThanOrEqual(total * 2);
		const { month } = event!.data;
		const ticket = (await send(omar, "tools/call", { name: "generate_sales_report", arguments: { ...H1, from_month: month, to_month: month } }, TASKS)) as Reply;
		expect(ticket.result?.taskId, JSON.stringify(ticket)).toBeTypeOf("string");
	});
});
