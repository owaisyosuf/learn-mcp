// MCP Events (the io.modelcontextprotocol/events extension), the server's side. The SDK has nothing for
// it yet, so the rules we need are written here. There are two ways to hear about an event:
//
//   events/poll        the app asks now and then "anything new since this bookmark?" (Claude Code)
//   events/subscribe   the app leaves an address, and we send each event there (ChatGPT)
//
// Checked on 2027-01-02: Claude Code can poll, ChatGPT can only be sent to, and claude.ai can do neither,
// so it uses the list_recent_events tool. The third way, a connection that stays open, isn't offered: a
// Worker would have to hold one for every user.
//
// Any member may listen. Who the user is comes from the tenant context, never from the request.
import { type McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";
import { logDbError } from "./db.ts";
import { EVENT_NAMES, EVENT_TYPES, type EventName, pollEvents } from "./events.ts";
import type { Db } from "./settings.ts";
import type { TenantContext } from "./tenant.ts";
import { MAX_SUBSCRIPTIONS, type UserState } from "./user-state.ts";
import { callbackUrl, challenge, secretBytes } from "./webhooks.ts";

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

// From the extension's table of errors.
const NOT_FOUND = -32023;
const RESOURCE_EXHAUSTED = -32025;
const UNSUPPORTED = -32026;
// The table says -32027 now. ChatGPT, the only app that uses it, still documents the number of an
// earlier draft, so this one follows ChatGPT: https://learn.chatgpt.com/docs (MCP Events).
const CALLBACK_ENDPOINT_ERROR = -32015;

// How often an app should ask. Each question wakes the database, so not more often than people need.
const POLL_MS = 60_000;
const MAX_POLL_EVENTS = 100;

const HOUR = 3_600_000;
const MIN_LIFETIME = 5 * 60_000;
export const MAX_LIFETIME = 24 * HOUR;

const invalid = (message: string) => new ProtocolError(ProtocolErrorCode.InvalidParams, message);

// Neither event has a filter, so the arguments must be empty.
const eventArguments = z.strictObject({}).nullish();
const delivery = z.object({ mode: z.string().optional(), url: z.string() });
const pollParams = z.object({
	name: z.string(),
	arguments: eventArguments,
	cursor: z.string().max(200).nullish(),
	maxAgeMs: z.number().int().min(0).nullish(),
	maxEvents: z.number().int().min(1).nullish(),
});
const subscribeParams = z.object({
	name: z.string(),
	arguments: eventArguments,
	delivery: delivery.extend({ secret: z.string() }),
	cursor: z.string().max(200).nullish(),
	ttlMs: z.number().int().min(0).nullish(),
});
const unsubscribeParams = z.object({ name: z.string(), arguments: eventArguments, delivery });

function knownEvent(name: string): EventName {
	const found = EVENT_NAMES.find((known) => known === name);
	if (!found) throw new ProtocolError(NOT_FOUND, `There is no event with this name. The events are: ${EVENT_NAMES.join(", ")}.`, { kind: "event" });
	return found;
}

function usableUrl({ mode, url }: z.infer<typeof delivery>): string {
	if (mode !== undefined && mode !== "webhook") {
		throw new ProtocolError(UNSUPPORTED, "Only webhook delivery can be subscribed to. Otherwise use events/poll.", { feature: "deliveryMode", value: mode });
	}
	const usable = callbackUrl(url);
	if (!usable) throw invalid("delivery.url must be an https address on a public host, without a user name, password or fragment.");
	return usable;
}

// The same user, address and event always give the same ID, so subscribing twice is one subscription.
async function subscriptionId({ orgId, userId }: TenantContext, url: string, name: EventName): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([orgId, userId, url, name])));
	return `sub_${Array.from(new Uint8Array(digest).slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function registerEvents(server: McpServer, tenant: TenantContext, db: Db, diary: () => DurableObjectStub<UserState>): void {
	server.server.registerCapabilities({
		extensions: { [EVENTS_EXTENSION]: {} },
		// ChatGPT looks for the word here instead.
		...({ events: {} } as object),
	});

	const orUnavailable = async <T>(work: Promise<T>): Promise<T> => {
		try {
			return await work;
		} catch (error) {
			logDbError("an events request failed", tenant, error);
			throw new ProtocolError(ProtocolErrorCode.InternalError, "Events could not be reached right now. Try again in a moment.");
		}
	};

	server.server.setRequestHandler("events/list", { params: z.object({ cursor: z.string().nullish() }).optional() }, async () => ({
		resultType: "complete",
		events: EVENT_NAMES.map((name) => ({
			name,
			title: EVENT_TYPES[name].title,
			description: EVENT_TYPES[name].description,
			delivery: ["webhook", "poll"],
			inputSchema: { type: "object", properties: {}, additionalProperties: false },
			payloadSchema: z.toJSONSchema(EVENT_TYPES[name].payload),
		})),
	}));

	server.server.setRequestHandler("events/poll", { params: pollParams }, async (params) => {
		const name = knownEvent(params.name);
		const { events, cursor, truncated, hasMore } = await orUnavailable(
			db((client) =>
				pollEvents(client, tenant, {
					name,
					cursor: params.cursor ?? null,
					maxAgeMs: params.maxAgeMs ?? null,
					limit: Math.min(params.maxEvents ?? 50, MAX_POLL_EVENTS),
				}),
			),
		);
		return { resultType: "complete", events, cursor, truncated, hasMore, nextPollMs: POLL_MS };
	});

	server.server.setRequestHandler("events/subscribe", { params: subscribeParams }, async (params) => {
		const name = knownEvent(params.name);
		const url = usableUrl(params.delivery);
		const { secret } = params.delivery;
		if (!secretBytes(secret)) throw invalid("delivery.secret must be whsec_ followed by the base64 of 24 to 64 random bytes.");
		const id = await subscriptionId(tenant, url, name);

		let verifiedAt = await orUnavailable(diary().verifiedAt(url));
		if (verifiedAt === null) {
			// A challenge is a call to an address the user chose, so it counts as a call that writes.
			const { allowed, retry_after_seconds } = await orUnavailable(diary().takeWriteCall());
			if (!allowed) throw new ProtocolError(RESOURCE_EXHAUSTED, `Too many changes. Try again in ${retry_after_seconds} seconds.`, { limit: "writes_per_minute" });
			const failure = await challenge({ subscriptionId: id, url, secrets: [secret] });
			if (failure) {
				// The address never goes into the log: whoever has it could be able to post to it.
				console.warn("a callback address was not confirmed", { orgId: tenant.orgId, userId: tenant.userId, reason: failure });
				throw new ProtocolError(CALLBACK_ENDPOINT_ERROR, "The callback address could not be confirmed.", { reason: failure });
			}
			verifiedAt = Date.now();
		}

		// Never longer than asked, apart from a minimum, and never without an end.
		const lifetime = Math.min(Math.max(params.ttlMs ?? MAX_LIFETIME, MIN_LIFETIME), MAX_LIFETIME);
		const expiresAt = Date.now() + lifetime;
		const saved = await orUnavailable(diary().subscribe({ id, name, url, secret, verified_at: verifiedAt, expires_at: expiresAt }));
		if (!saved) throw new ProtocolError(RESOURCE_EXHAUSTED, `A user can have at most ${MAX_SUBSCRIPTIONS} subscriptions.`, { limit: "subscriptions", max: MAX_SUBSCRIPTIONS });
		return {
			resultType: "complete",
			id,
			refreshBefore: new Date(expiresAt).toISOString(),
			// What is sent starts from now and has no bookmark. Older events are in list_recent_events.
			cursor: null,
			truncated: typeof params.cursor === "string",
		};
	});

	// Stopping twice is fine: the second time there is nothing left to stop.
	server.server.setRequestHandler("events/unsubscribe", { params: unsubscribeParams }, async (params) => {
		const id = await subscriptionId(tenant, usableUrl(params.delivery), knownEvent(params.name));
		await orUnavailable(diary().unsubscribe(id));
		return {};
	});
}
