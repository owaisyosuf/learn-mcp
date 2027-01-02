// Sending an event to an address somebody gave us (a webhook).
//
// The address comes from outside, so it is treated as hostile. Somebody could name a machine inside a
// private network, or a stranger's website that our server would then flood. So, every time:
//   - https only, and no user name, password or #fragment in the address;
//   - the host must be public, and so must every IP address its name leads to at that moment;
//   - a redirect is never followed, because it could lead somewhere private;
//   - before the first event, the address must answer a challenge, which proves that it wants them.
//
// One limit: a Worker can't connect to the exact IP address it checked, so a name that changes in
// between is stopped by Cloudflare, whose Workers can't reach private networks at all.
import { isPublicRoutableHost } from "@better-auth/core/utils/host";

const TIMEOUT_MS = 10_000;
const MAX_URL = 2000;
const MAX_ANSWER_BYTES = 4096;

// What we say about a failure. Never the address's own words: they would tell a stranger about it.
export type Failure = "connection_refused" | "timeout" | "http_3xx" | "http_4xx" | "http_5xx" | "challenge_failed";
export type Outcome = { ok: true; answer: string } | { ok: false; reason: Failure; retry: boolean };

export interface Target {
	subscriptionId: string;
	url: string;
	// Usually one. Two for a short time after the receiver changed its secret.
	secrets: string[];
}

// The address in its normal form, or undefined if it may not be used.
export function callbackUrl(text: string): string | undefined {
	if (text.length > MAX_URL || !URL.canParse(text)) return undefined;
	const url = new URL(text);
	if (url.protocol !== "https:" || url.username || url.password || url.hash) return undefined;
	return isPublicRoutableHost(url.hostname) ? url.href : undefined;
}

// whsec_ and then base64 of 24 to 64 random bytes.
export function secretBytes(secret: string): Uint8Array<ArrayBuffer> | undefined {
	const encoded = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret)?.[1];
	if (!encoded) return undefined;
	try {
		const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
		return bytes.length >= 24 && bytes.length <= 64 ? bytes : undefined;
	} catch {
		return undefined;
	}
}

// Does the name lead to public addresses only? Asked over https, from Cloudflare's own DNS service.
async function leadsToPublicAddresses(hostname: string): Promise<boolean> {
	// Already an address: callbackUrl has checked it.
	if (hostname.startsWith("[") || /^[\d.]+$/.test(hostname)) return true;
	const answers = await Promise.all(
		["A", "AAAA"].map(async (type) => {
			const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`, {
				headers: { accept: "application/dns-json" },
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
			if (!response.ok) throw new Error("DNS did not answer");
			const { Answer = [] } = (await response.json()) as { Answer?: { type: number; data: string }[] };
			return Answer.filter((line) => line.type === 1 || line.type === 28).map((line) => line.data);
		}),
	);
	const addresses = answers.flat();
	return addresses.length > 0 && addresses.every(isPublicRoutableHost);
}

// The Standard Webhooks signature: an HMAC over the ID, the time and the exact bytes of the body.
export async function sign(secret: string, messageId: string, timestamp: number, body: string): Promise<string> {
	const bytes = secretBytes(secret);
	if (!bytes) throw new Error("The webhook secret is not valid.");
	const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${messageId}.${timestamp}.${body}`));
	return `v1,${btoa(String.fromCharCode(...new Uint8Array(signature)))}`;
}

async function readLittle(response: Response): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) return "";
	const decoder = new TextDecoder();
	let text = "";
	while (text.length <= MAX_ANSWER_BYTES) {
		const { done, value } = await reader.read();
		if (done) return text;
		text += decoder.decode(value, { stream: true });
	}
	await reader.cancel();
	return "";
}

// One signed POST. Each try gets a new time and signature, and keeps its message ID.
export async function post(target: Target, messageId: string, payload: unknown): Promise<Outcome> {
	try {
		const url = callbackUrl(target.url);
		if (!url || !(await leadsToPublicAddresses(new URL(url).hostname))) return { ok: false, reason: "connection_refused", retry: false };
		const body = JSON.stringify(payload);
		const timestamp = Math.floor(Date.now() / 1000);
		const signatures = await Promise.all(target.secrets.map((secret) => sign(secret, messageId, timestamp, body)));
		const response = await fetch(url, {
			method: "POST",
			redirect: "manual",
			signal: AbortSignal.timeout(TIMEOUT_MS),
			headers: {
				"content-type": "application/json",
				"webhook-id": messageId,
				"webhook-timestamp": String(timestamp),
				"webhook-signature": signatures.join(" "),
				"x-mcp-subscription-id": target.subscriptionId,
			},
			body,
		});
		if (response.ok) return { ok: true, answer: await readLittle(response) };
		await response.body?.cancel();
		const { status } = response;
		if (status < 400) return { ok: false, reason: "http_3xx", retry: false };
		// 410: "I don't want this one". 413: "too large". Sending the same again can't help.
		return { ok: false, reason: status < 500 ? "http_4xx" : "http_5xx", retry: status !== 410 && status !== 413 };
	} catch (error) {
		return { ok: false, reason: (error as Error)?.name === "TimeoutError" ? "timeout" : "connection_refused", retry: true };
	}
}

// Asks the address to send a random word back. Only a receiver that expects us will. undefined: it did.
export async function challenge(target: Target): Promise<Failure | undefined> {
	const word = crypto.randomUUID();
	const outcome = await post(target, `msg_verification_${crypto.randomUUID()}`, { type: "verification", challenge: word });
	if (!outcome.ok) return outcome.reason;
	let answer: unknown;
	try {
		answer = (JSON.parse(outcome.answer) as { challenge?: unknown } | null)?.challenge;
	} catch {
		return "challenge_failed";
	}
	const [sent, got] = [word, typeof answer === "string" ? answer : ""].map((text) => new TextEncoder().encode(text)) as [Uint8Array, Uint8Array];
	// Compared in constant time, so the time it takes says nothing about how much was right.
	return sent.length === got.length && crypto.subtle.timingSafeEqual(sent, got) ? undefined : "challenge_failed";
}
