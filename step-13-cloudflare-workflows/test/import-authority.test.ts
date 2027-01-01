// Who an import may act for: the user can lose the right to import while it runs, and a message can
// name the wrong company. Nothing may be written in either case.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../db/seed-demo.ts";
import { withDb } from "../src/db.ts";
import { connectTestUser, type TestUser } from "./auth-helpers.ts";
import { csvOf, deliver, good, ordersOf, QUEUE, setRole, start, statusOf } from "./import-helpers.ts";
import { removeCompanies } from "./mcp-helpers.ts";

describe.skipIf(env.OWNER_DATABASE_URL === "")("an import acts only for who may import", () => {
	let asma: TestUser;
	let bano: TestUser; // another company
	beforeAll(async () => {
		[asma, bano] = await Promise.all([connectTestUser("asma.authority@example.com"), connectTestUser("bano.authority@example.com")]);
		await Promise.all([asma, bano].map((user) => withDb(env.OWNER_DATABASE_URL, (db) => copyDemoData(db, user.orgId))));
	});
	afterAll(async () => {
		if (asma && bano) await removeCompanies([asma.orgId, bano.orgId]);
	});

	it("a user removed half-way: the saved orders stay, and the other batches are refused", async () => {
		const { id, messages } = await start(bano, csvOf(...Array.from({ length: 120 }, (_, i) => good(i + 1))));
		expect(messages).toHaveLength(3);
		await deliver([messages[0]]);
		const member = await env.AUTH_DB.prepare("SELECT * FROM member WHERE userId = ?1").bind(bano.userId).first<Record<string, unknown>>();
		await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ?1").bind(bano.userId).run();
		expect((await deliver(messages.slice(1))).explicitAcks).toEqual(["m0", "m1"]); // refused, not retried
		expect(await ordersOf(bano.orgId, id)).toHaveLength(50);
		expect(await statusOf(bano, id)).toMatchObject({
			status: "refused", finished: true, rows_saved: 50, rows_waiting: 70,
			stopped_reason: "The user who started this import is no longer a member of the company.",
		});
		// Back in the company, as an admin again: an import that was refused stays refused.
		const columns = Object.keys(member!);
		await env.AUTH_DB.prepare(`INSERT INTO member (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).bind(...Object.values(member!)).run();
		await deliver([messages[1]]);
		expect(await ordersOf(bano.orgId, id)).toHaveLength(50);
	});

	it("a user made a member half-way is refused too", async () => {
		const { id, messages } = await start(bano, csvOf(good(501)));
		await setRole(bano, "member");
		await deliver(messages);
		await setRole(bano, "admin");
		expect(await ordersOf(bano.orgId, id)).toEqual([]);
		expect((await statusOf(bano, id))?.stopped_reason).toContain("no longer an admin");
	});

	it("an import can't write into another company, whatever the envelope says", async () => {
		const { id, messages } = await start(asma, csvOf(good(601)));
		const message = messages[0]!;
		const counts = () => Promise.all([ordersOf(asma.orgId, id), ordersOf(bano.orgId, id)]).then((all) => all.map((o) => o.length));
		for (const envelope of [
			{ ...message.envelope, orgId: bano.orgId, userId: bano.userId }, // Asma's import, in Bano's name
			{ ...message.envelope, orgId: bano.orgId }, // Asma isn't in Bano's company
			{ ...message.envelope, userId: bano.userId }, // nor Bano in hers
		]) {
			await deliver([{ ...message, envelope }]);
			await deliver([{ ...message, envelope }], { queue: `${QUEUE}-dlq` });
			expect(await counts()).toEqual([0, 0]);
		}
		// None of them harmed the real import.
		expect(await statusOf(asma, id)).toMatchObject({ status: "running", rows_waiting: 1 });
		await deliver(messages);
		expect(await counts()).toEqual([1, 0]);
	});
});
