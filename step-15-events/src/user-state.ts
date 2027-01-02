// The user's "diary": a Durable Object, one per signed-in user per company.
//
// The Worker that serves /mcp remembers nothing between requests. What must be remembered
// exactly, for a short time, lives here: the order a user is building over several messages, when
// they called the tools that write, for the rate limit, and where their events should be sent.
// Every request for one name reaches the same object, and it runs one of these methods at a
// time, so two calls can't both read an old draft and overwrite each other.
//
// It is not a business database: the finished order goes to Neon, and the draft is then gone.
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import type { EventName } from "./events.ts";
import { type TenantContext, tenantObjectName } from "./tenant.ts";
import { MAX_ORDER_LINES } from "./widget-data.ts";

// The rate limit: this many calls to tools that write, per user per company, in any 60 seconds.
export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_MS = 60_000;

// A draft nobody has changed for this long is cleared.
export const DRAFT_LIFETIME_MS = 24 * 60 * 60 * 1000;

// Events (src/event-protocol.ts).
export const MAX_SUBSCRIPTIONS = 20;
const VERIFIED_FOR_MS = 24 * 60 * 60 * 1000;
// How long both secrets sign after the receiver changed its secret.
const OLD_SECRET_MS = 10 * 60 * 1000;
// How many sent events each subscription remembers, to recognise a second copy.
const REMEMBER_SENT = 100;

export interface Subscription {
	id: string;
	name: EventName;
	url: string;
	secret: string;
	verified_at: number; // when the address last answered a challenge
	expires_at: number;
}
type StoredSubscription = Subscription & { old_secret: { secret: string; until: number } | null };

export interface DraftLine {
	product: string;
	quantity: number;
}

export interface Draft {
	// Made here, never by the model. Neon saves it with the order, and refuses a second order
	// with the same one (migration 0013).
	id: string;
	customer: string | null;
	items: DraftLine[];
	// True from the moment submit_draft starts until we know how it ended. The draft can't be
	// changed meanwhile, so what was saved is always what the draft says.
	submitting: boolean;
	touched_at: number; // when it was last changed, in milliseconds
}

// quantity is the new TOTAL for that product, and 0 takes it out. A repeated call then changes
// nothing, while "add 5 more" sent twice would add 10.
export interface DraftChange {
	customer: string | null; // null: leave it as it is
	items: DraftLine[];
}

export type ChangeResult = { ok: true; draft: Draft } | { ok: false; reason: "submitting" | "too_many_lines" };
export interface DraftView {
	draft: Draft | null;
	last_order_no: string | null; // the order the user's last submitted draft became
}

// What view_draft and the other draft tools show the model.
export const draftSchema = z.object({
	customer: z.string().nullable(),
	items: z.array(z.object({ product: z.string(), quantity: z.number() })),
	last_order_no: z.string().nullable(),
});

const sameProduct = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export class UserState extends DurableObject<Env> {
	// Always read from storage, never kept in a class field: the object can be stopped at any
	// moment, and only its storage survives. A write is on disk before the reply goes out.
	private read(): Draft | null {
		return this.ctx.storage.kv.get<Draft>("draft") ?? null;
	}
	// An object has one alarm, and a new one replaces it. So it is always set to the first thing that
	// ends: the draft or a subscription.
	private async setNextAlarm(): Promise<void> {
		const draft = this.read();
		const ends = this.stored().map((subscription) => subscription.expires_at);
		if (draft) ends.push(draft.touched_at + DRAFT_LIFETIME_MS);
		if (ends.length > 0) await this.ctx.storage.setAlarm(Math.min(...ends));
		else await this.ctx.storage.deleteAlarm();
	}
	// Every change starts the 24 hours again.
	private async save(changed: Omit<Draft, "touched_at">): Promise<Draft> {
		const draft = { ...changed, touched_at: Date.now() };
		this.ctx.storage.kv.put("draft", draft);
		await this.setNextAlarm();
		return draft;
	}
	private async remove(): Promise<void> {
		this.ctx.storage.kv.delete("draft");
		await this.setNextAlarm();
	}

	// ----------------------------------------------------------------------------- rate limit

	// Counts one call to a tool that writes, or says how long to wait. There is no `await` between
	// reading the list and saving it, so of many calls at the same moment exactly 20 get through.
	// It keeps the time of each call, not one number per clock minute: with those, 20 calls at
	// 10:00:59 and 20 more at 10:01:00 would all pass. A refused call isn't counted.
	takeWriteCall(): { allowed: boolean; retry_after_seconds: number } {
		const now = Date.now();
		const calls = (this.ctx.storage.kv.get<number[]>("write_calls") ?? []).filter((at) => at > now - WRITE_WINDOW_MS);
		if (calls.length >= WRITE_LIMIT) {
			// A place comes free when the oldest of the calls is a minute old.
			return { allowed: false, retry_after_seconds: Math.max(1, Math.ceil((calls[0]! + WRITE_WINDOW_MS - now) / 1000)) };
		}
		this.ctx.storage.kv.put("write_calls", [...calls, now]);
		return { allowed: true, retry_after_seconds: 0 };
	}

	// ------------------------------------------------------------------------------ clean-up

	// Cloudflare wakes the object for this, even if no request ever comes again. An alarm can run
	// more than once, so it looks at each thing's own time and never trusts that it was called.
	override async alarm(): Promise<void> {
		const draft = this.read();
		if (draft && Date.now() >= draft.touched_at + DRAFT_LIFETIME_MS) this.ctx.storage.kv.delete("draft");
		for (const { id, expires_at } of this.stored()) if (Date.now() >= expires_at) this.forget(id);
		await this.setNextAlarm();
	}

	// ------------------------------------------------------------------------- subscriptions

	// Everything stored, also what has ended and waits for the alarm.
	private stored(): StoredSubscription[] {
		return Array.from(this.ctx.storage.kv.list<StoredSubscription>({ prefix: "subscription:" }), ([, subscription]) => subscription);
	}
	private live(): StoredSubscription[] {
		return this.stored().filter((subscription) => subscription.expires_at > Date.now());
	}
	private forget(id: string): void {
		this.ctx.storage.kv.delete(`subscription:${id}`);
		this.ctx.storage.kv.delete(`sent:${id}`);
	}

	// Has this user's address answered a challenge in the last 24 hours? Then it isn't asked again.
	verifiedAt(url: string): number | null {
		const times = this.live().filter((subscription) => subscription.url === url).map((subscription) => subscription.verified_at);
		const latest = Math.max(0, ...times);
		return latest > Date.now() - VERIFIED_FOR_MS ? latest : null;
	}

	// New, or the same one again, which only gives it more time. false: the user has too many.
	async subscribe(subscription: Subscription): Promise<boolean> {
		const live = this.live();
		const before = live.find(({ id }) => id === subscription.id);
		if (!before && live.length >= MAX_SUBSCRIPTIONS) return false;
		const old_secret = before && before.secret !== subscription.secret ? { secret: before.secret, until: Date.now() + OLD_SECRET_MS } : (before?.old_secret ?? null);
		this.ctx.storage.kv.put(`subscription:${subscription.id}`, { ...subscription, old_secret });
		await this.setNextAlarm();
		return true;
	}

	async unsubscribe(id: string): Promise<void> {
		this.forget(id);
		await this.setNextAlarm();
	}

	// The user is no longer in the company.
	async dropSubscriptions(): Promise<void> {
		for (const { id } of this.stored()) this.forget(id);
		await this.setNextAlarm();
	}

	// Which events this user waits for. The addresses and secrets stay here until something is sent.
	subscriptions(): { id: string; name: EventName }[] {
		return this.live().map(({ id, name }) => ({ id, name }));
	}

	// Where to send this event, or null if the subscription has ended or already got it.
	targetFor(id: string, name: EventName, eventId: string): { url: string; secrets: string[] } | null {
		const subscription = this.live().find((one) => one.id === id && one.name === name);
		if (!subscription || (this.ctx.storage.kv.get<string[]>(`sent:${id}`) ?? []).includes(eventId)) return null;
		const { url, secret, old_secret } = subscription;
		return { url, secrets: old_secret && old_secret.until > Date.now() ? [secret, old_secret.secret] : [secret] };
	}

	// Only after the receiver said yes. If the subscription ended meanwhile there is nothing to remember.
	markSent(id: string, eventId: string): void {
		if (!this.live().some((one) => one.id === id)) return;
		const sent = this.ctx.storage.kv.get<string[]>(`sent:${id}`) ?? [];
		this.ctx.storage.kv.put(`sent:${id}`, [...sent, eventId].slice(-REMEMBER_SENT));
	}

	// ----------------------------------------------------------------------------- the draft

	view(): DraftView {
		return { draft: this.read(), last_order_no: this.ctx.storage.kv.get<string>("last_order_no") ?? null };
	}

	async change({ customer, items }: DraftChange): Promise<ChangeResult> {
		const draft = this.read() ?? { id: crypto.randomUUID(), customer: null, items: [], submitting: false };
		if (draft.submitting) return { ok: false, reason: "submitting" };

		const lines = [...draft.items];
		for (const { product, quantity } of items) {
			const at = lines.findIndex((line) => sameProduct(line.product, product));
			if (at === -1) lines.push({ product, quantity });
			else lines[at] = { product: lines[at]!.product, quantity };
		}
		const kept = lines.filter((line) => line.quantity > 0);
		if (kept.length > MAX_ORDER_LINES) return { ok: false, reason: "too_many_lines" };
		return { ok: true, draft: await this.save({ ...draft, customer: customer ?? draft.customer, items: kept }) };
	}

	// Says whether a submit was still open, because then an order may already exist.
	async clear(): Promise<{ had_draft: boolean; was_submitting: boolean }> {
		const draft = this.read();
		await this.remove();
		return { had_draft: draft !== null, was_submitting: draft?.submitting ?? false };
	}

	// ------------------------------------------------------ submitting, in three small steps

	// 1. Freeze the draft and hand it over. Allowed again while frozen: that is how a submit whose
	// result got lost is finished.
	async beginSubmit(): Promise<DraftView & { ready: boolean }> {
		const { draft, last_order_no } = this.view();
		const ready = draft !== null && draft.customer !== null && draft.items.length > 0;
		return { ready, last_order_no, draft: ready ? await this.save({ ...draft, submitting: true }) : draft };
	}

	// 2a. The order is in Neon: only now may the draft go. The ID is checked, so a slow reply can
	// never remove a newer draft.
	async finishSubmit(draftId: string, orderNo: string): Promise<void> {
		this.ctx.storage.kv.put("last_order_no", orderNo);
		if (this.read()?.id === draftId) await this.remove();
	}

	// 2b. Neon surely saved nothing: the user may fix the draft.
	async cancelSubmit(draftId: string): Promise<void> {
		const draft = this.read();
		if (draft?.id === draftId) await this.save({ ...draft, submitting: false });
	}
}

// THE way to reach a diary. The name is built from the verified company and user in the tenant
// context, never from a tool's input: whoever could choose the name could open anyone's diary.
export function userState(env: Pick<Env, "USER_STATE">, tenant: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<UserState> {
	// The binding names the class as text, so TypeScript has to be told which class it is.
	const diaries = env.USER_STATE as unknown as DurableObjectNamespace<UserState>;
	return diaries.getByName(tenantObjectName(tenant));
}
