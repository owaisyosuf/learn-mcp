// A pretend internet for the webhook tests: names that lead to addresses, and receivers that check the
// signature themselves, with Node's own HMAC and none of our code.
import { createHmac } from "node:crypto";
import { vi } from "vitest";

export const SECRET = `whsec_${btoa("a-secret-of-thirty-two-bytes-ok!")}`;
export const OTHER_SECRET = `whsec_${btoa("another-secret-of-32-bytes-long!")}`;

export interface Received {
	url: string;
	id: string;
	subscription: string;
	signatures: string[];
	body: Record<string, unknown>;
	signedWith: (secret: string) => boolean;
}

export function pretendInternet() {
	const received: Received[] = [];
	const answers = new Map<string, () => Response | Promise<Response>>(); // by host; otherwise 200
	const names = new Map<string, string[]>(); // by host; otherwise one public address
	const real = globalThis.fetch;
	const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.hostname === "cloudflare-dns.com") {
			const ipv6 = url.searchParams.get("type") === "AAAA";
			const found = (names.get(url.searchParams.get("name")!) ?? ["93.184.215.14"]).filter((address) => address.includes(":") === ipv6);
			return Response.json({ Answer: found.map((data) => ({ type: ipv6 ? 28 : 1, data })) });
		}
		if (!url.hostname.endsWith(".test-receiver.com")) return real(input, init);
		if (init?.redirect !== "manual") throw new Error("this request would follow a redirect");
		const headers = new Headers(init.headers);
		const text = String(init.body);
		const id = headers.get("webhook-id")!;
		const signatures = headers.get("webhook-signature")!.split(" ");
		const body = JSON.parse(text) as Record<string, unknown>;
		const signedWith = (secret: string) =>
			signatures.includes(`v1,${createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(`${id}.${headers.get("webhook-timestamp")}.${text}`).digest("base64")}`);
		received.push({ url: url.href, id, subscription: headers.get("x-mcp-subscription-id")!, signatures, body, signedWith });
		const answer = answers.get(url.hostname);
		if (answer) return answer();
		return body.type === "verification" ? Response.json({ challenge: body.challenge }) : new Response(null, { status: 204 });
	});
	const events = (url?: string) => received.filter((one) => one.body.type === undefined && (url === undefined || one.url === url));
	return { received, events, answers, names, stop: () => spy.mockRestore() };
}
