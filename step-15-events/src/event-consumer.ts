// The events queue's side: it finds who wants an event and sends it to them, with nobody waiting.
//
//   1. "event X happened in company A"  ->  one message for each subscription in company A
//   2. "send event X to subscription S" ->  check the user again, then one signed POST
//   3. "look for stuck events in A"     ->  put the ones that never went out on the queue (every hour)
//
// 1 and 2 are apart so that a receiver that is down is tried again alone: the others aren't sent a
// second copy. A queue can still deliver a message twice. So the user's diary remembers what was sent,
// and for the rare copy that gets past it, the receiver recognises the event ID.
import { z } from "zod";
import { forTenant, logDbError } from "./db.ts";
import { eventById, type EventMessage, type OutgoingEvent, publishWaiting } from "./events.ts";
import { type DatabaseEnv, inCompany, tenantDatabase } from "./router.ts";
import { loadTenant, type TenantStores } from "./tenant.ts";
import { userState } from "./user-state.ts";
import { post } from "./webhooks.ts";

type Stores = TenantStores & DatabaseEnv & Pick<Env, "USER_STATE"> & { EVENTS: Pick<Queue<EventMessage>, "sendBatch"> };

const envelope = z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string() });
const messageSchema = z.union([
	z.strictObject({ envelope, eventId: z.string().min(1) }),
	z.strictObject({ envelope, eventId: z.string().min(1), subscriptionId: z.string().min(1) }),
	z.strictObject({ envelope, sweep: z.literal(true) }),
]);

// The hourly check has no person behind it, so it goes by a name of its own. It may only put events
// on the queue that are already written down.
const SWEEPER = "service:event-sweeper";

// After a failure: 30 seconds, then 1, 2 and 4 minutes. Then the dead-letter queue.
const retrySeconds = (attempts: number) => 30 * 2 ** (Math.max(attempts, 1) - 1);
const DEAD_LETTER_RETRY_SECONDS = 600;
const MAX_BATCH = 100;

class ReceiverProblem extends Error {}

// The Worker's queue() handler, for the events queue and its dead-letter queue.
export async function consumeEvents(batch: MessageBatch, env: Stores): Promise<void> {
	const deadLetter = batch.queue.endsWith("-dlq");
	await Promise.all(
		batch.messages.map(async (message) => {
			const parsed = messageSchema.safeParse(message.body);
			if (!parsed.success) {
				console.error("an event message was not readable and was dropped", { queue: batch.queue, id: message.id });
				message.ack();
				return;
			}
			const job = parsed.data;
			const who = { orgId: job.envelope.orgId, userId: job.envelope.userId };
			try {
				if ("sweep" in job) await inCompanySweep(env, who.orgId);
				else if (!("subscriptionId" in job)) await fanOut(env, job);
				// The receiver didn't answer five times. The event stays in list_recent_events.
				else if (deadLetter) console.error("an event could not be delivered", { ...who, eventId: job.eventId, subscriptionId: job.subscriptionId });
				else await deliver(env, job);
				message.ack();
			} catch (error) {
				if (error instanceof ReceiverProblem) console.warn("a receiver did not take an event", { ...who, reason: error.message, attempt: message.attempts });
				else logDbError("an event message failed", who, error);
				// In the dead-letter queue only our own side is tried again: a saved event must reach its readers.
				message.retry({ delaySeconds: deadLetter ? DEAD_LETTER_RETRY_SECONDS : retrySeconds(message.attempts) });
			}
		}),
	);
}

// 1. The subscriptions live with each user, so every current member of this one company is asked.
async function fanOut(env: Stores, job: { envelope: EventMessage["envelope"]; eventId: string }): Promise<void> {
	const { orgId, requestId } = job.envelope;
	const { results: members } = await env.AUTH_DB.prepare("SELECT userId FROM member WHERE organizationId = ?1").bind(orgId).all<{ userId: string }>();
	const wanted = (
		await Promise.all(members.map(async ({ userId }) => (await userState(env, { orgId, userId }).subscriptions()).map((subscription) => ({ userId, ...subscription }))))
	).flat();
	// Most of the time nobody listens, and then the database isn't asked.
	if (wanted.length === 0) return;
	const event = await inCompany(env, orgId, (db) => eventById(db, { orgId }, job.eventId));
	if (!event) return notOurs(job);
	const messages = wanted
		.filter(({ name }) => name === event.name)
		.map(({ userId, id }) => ({ body: { envelope: { orgId, userId, requestId }, eventId: job.eventId, subscriptionId: id } }));
	for (let i = 0; i < messages.length; i += MAX_BATCH) await env.EVENTS.sendBatch(messages.slice(i, i + MAX_BATCH));
}

// 2. One event to one subscription. The envelope names the subscriber here.
async function deliver(env: Stores, job: { envelope: EventMessage["envelope"]; eventId: string; subscriptionId: string }): Promise<void> {
	const diary = userState(env, job.envelope);
	// The user may have been removed since they subscribed, even since the event happened. Their role
	// doesn't matter: every member may see these events.
	const member = await loadTenant(env, job.envelope);
	if (!member.ok) {
		await diary.dropSubscriptions();
		return;
	}
	const { tenant } = member;
	const event = await forTenant(tenantDatabase(env, tenant), (db) => eventById(db, tenant, job.eventId));
	if (!event) return notOurs(job);
	const target = await diary.targetFor(job.subscriptionId, event.name, job.eventId);
	if (!target) return; // it ended, or this event was sent to it already
	const outgoing: OutgoingEvent & { cursor: null } = { ...event, cursor: null };
	// The extension's text wants an ID of its own for each message. ChatGPT wants the event's ID here.
	const outcome = await post({ subscriptionId: job.subscriptionId, ...target }, job.eventId, outgoing);
	if (outcome.ok) await diary.markSent(job.subscriptionId, job.eventId);
	else if (outcome.retry) throw new ReceiverProblem(outcome.reason);
	else console.warn("a receiver refused an event", { orgId: tenant.orgId, userId: tenant.userId, reason: outcome.reason });
}

function notOurs({ envelope: { orgId, userId }, eventId }: Pick<EventMessage, "envelope"> & { eventId: string }): void {
	console.error("an event message names an event that is not its company's", { orgId, userId, eventId });
}

// 3. Events that were saved but never reached the queue.
async function inCompanySweep(env: Stores, orgId: string): Promise<void> {
	await publishWaiting((work) => inCompany(env, orgId, work), env.EVENTS, orgId);
}

// The Worker's scheduled() handler. Each company gets a message of its own, so one company's database
// being down doesn't stop the others.
export async function sweepAllCompanies(env: Pick<Stores, "AUTH_DB" | "EVENTS">): Promise<void> {
	const { results } = await env.AUTH_DB.prepare("SELECT id FROM organization ORDER BY id").all<{ id: string }>();
	for (let i = 0; i < results.length; i += MAX_BATCH) {
		await env.EVENTS.sendBatch(
			results.slice(i, i + MAX_BATCH).map(({ id }) => ({ body: { envelope: { orgId: id, userId: SWEEPER, requestId: crypto.randomUUID() }, sweep: true as const } })),
		);
	}
}
