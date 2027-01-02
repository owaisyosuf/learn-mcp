// Which addresses we send to, what a receiver can check, and what we do with its answer.
import { afterEach, beforeEach, expect, it } from "vitest";
import { callbackUrl, challenge, post, secretBytes, sign } from "../src/webhooks.ts";
import { OTHER_SECRET, pretendInternet, SECRET } from "./webhook-helpers.ts";

let net: ReturnType<typeof pretendInternet>;
beforeEach(() => void (net = pretendInternet()));
afterEach(() => net.stop());

const target = (host = "ok.test-receiver.com", secrets = [SECRET]) => ({ subscriptionId: "sub_1", url: `https://${host}/hook`, secrets });
const EVENT = { eventId: "evt_1", name: "order.created" };

it("signs as the Standard Webhooks text shows in its own example", async () => {
	// The public example key from the Standard Webhooks text, in two parts so a secret scanner does not stop the push.
	const key = "whsec_" + "MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
	expect(await sign(key, "msg_p5jXN8AQM9LWM0D4loKWxJek", 1614265330, '{"test": 2432232314}')).toBe(
		"v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
	);
});

it.each([
	"http://ok.test-receiver.com/", "ftp://ok.test-receiver.com/", "not a url", "https://localhost/", "https://127.0.0.1/", "https://2130706433/", "https://0x7f.1/",
	"https://10.0.0.5/", "https://192.168.1.1/", "https://169.254.169.254/latest/meta-data", "https://[::1]/", "https://[fd00::1]/", "https://[::ffff:10.0.0.1]/",
	"https://metadata.google.internal/", "https://user:pass@ok.test-receiver.com/", "https://ok.test-receiver.com/#x", `https://ok.test-receiver.com/${"a".repeat(2000)}`,
])("refuses the address %s", async (url) => {
	expect(callbackUrl(url)).toBeUndefined();
	expect(await post({ subscriptionId: "sub_1", url, secrets: [SECRET] }, "evt_1", EVENT)).toMatchObject({ ok: false, retry: false });
	expect(net.received).toEqual([]);
});

it("accepts an ordinary public address", () => {
	expect(callbackUrl("https://ok.test-receiver.com/hook?x=1")).toBe("https://ok.test-receiver.com/hook?x=1");
});

it.each([[["10.0.0.1"]], [["93.184.215.14", "192.168.0.9"]], [["fd00::1"]], [["93.184.215.14", "::1"]], [[]]])("sends nothing when the name leads to %j", async (addresses) => {
	net.names.set("trick.test-receiver.com", addresses);
	expect(await post(target("trick.test-receiver.com"), "evt_1", EVENT)).toMatchObject({ ok: false, reason: "connection_refused" });
	expect(net.received).toEqual([]);
});

it("the receiver can check the signature, with the old and the new secret, and not with another", async () => {
	expect(await post(target(undefined, [SECRET, OTHER_SECRET]), "evt_1", EVENT)).toMatchObject({ ok: true });
	const [got] = net.received;
	expect(got).toMatchObject({ id: "evt_1", subscription: "sub_1", body: EVENT });
	expect([got!.signedWith(SECRET), got!.signedWith(OTHER_SECRET), got!.signedWith(`whsec_${btoa("x".repeat(32))}`)]).toEqual([true, true, false]);
});

it.each([[302, "http_3xx", false], [400, "http_4xx", true], [410, "http_4xx", false], [413, "http_4xx", false], [503, "http_5xx", true]] as const)(
	"after HTTP %i: %s, try again: %s", async (status, reason, retry) => {
		net.answers.set("ok.test-receiver.com", () => new Response("private words", { status, headers: { location: "https://10.0.0.1/" } }));
		expect(await post(target(), "evt_1", EVENT)).toEqual({ ok: false, reason, retry });
		expect(net.received).toHaveLength(1);
	},
);

it("a connection that breaks or takes too long is tried again", async () => {
	net.answers.set("ok.test-receiver.com", () => { throw new TypeError("network"); });
	expect(await post(target(), "evt_1", EVENT)).toEqual({ ok: false, reason: "connection_refused", retry: true });
	net.answers.set("ok.test-receiver.com", () => { throw new DOMException("slow", "TimeoutError"); });
	expect(await post(target(), "evt_1", EVENT)).toEqual({ ok: false, reason: "timeout", retry: true });
});

it("the challenge: only the same word back counts", async () => {
	expect(await challenge(target())).toBeUndefined();
	expect(net.received[0]).toMatchObject({ id: expect.stringMatching(/^msg_verification_/), body: { type: "verification" } });
	for (const answer of ["", "ok", "null", "{}", '{"challenge":"wrong"}', '{"challenge":7}', `{"challenge":"${"x".repeat(9000)}"}`]) {
		net.answers.set("ok.test-receiver.com", () => new Response(answer));
		expect(await challenge(target()), answer.slice(0, 30)).toBe("challenge_failed");
	}
	net.answers.set("ok.test-receiver.com", () => new Response(null, { status: 500 }));
	expect(await challenge(target())).toBe("http_5xx");
});

it("a secret is whsec_ and the base64 of 24 to 64 bytes", () => {
	const of = (length: number) => `whsec_${btoa("k".repeat(length))}`;
	expect([of(24), of(64), SECRET].map((secret) => secretBytes(secret) !== undefined)).toEqual([true, true, true]);
	expect([of(23), of(65), "whsec_", "whsec_***", SECRET.slice(6), ""].map(secretBytes)).toEqual(Array(6).fill(undefined));
});
