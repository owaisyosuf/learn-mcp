// The queue's side of an import: bad rows, retries, lost messages and get_import_status. Messages are
// handed to the consumer directly, so a test decides what arrives and how often; the last test goes
// through the real local queue.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../db/seed-demo.ts";
import { withDb } from "../src/db.ts";
import { consumeImports } from "../src/import-consumer.ts";
import { connectTestUser, type TestUser } from "./auth-helpers.ts";
import { csvOf, deliver, good, ordersOf, QUEUE, start, statusOf } from "./import-helpers.ts";
import { call, removeCompanies, textOf } from "./mcp-helpers.ts";

describe.skipIf(env.OWNER_DATABASE_URL === "")("the import consumer", () => {
	let asma: TestUser;
	let bano: TestUser; // another company
	beforeAll(async () => {
		[asma, bano] = await Promise.all([connectTestUser("asma.consumer@example.com"), connectTestUser("bano.consumer@example.com")]);
		await Promise.all([asma, bano].map((user) => withDb(env.OWNER_DATABASE_URL, (db) => copyDemoData(db, user.orgId))));
	});
	afterAll(async () => {
		if (asma && bano) await removeCompanies([asma.orgId, bano.orgId]);
	});

	it("saves good rows with their own date and price, and fails each bad row with its reason", async () => {
		const today = new Date();
		const nextYear = `${today.getUTCFullYear() + 1}-06-01`;
		const { id, messages } = await start(asma, csvOf(
			good(3),
			"2024-02-30,zain@zaindist.pk,Black Tea 500g,1,500",
			`${nextYear},zain@zaindist.pk,Black Tea 500g,1,500`,
			"2024-03-05,nobody@example.com,Black Tea 500g,1,500",
			"2024-03-05,zain@zaindist.pk,Black Te,1,500",
			"2024-03-05,zain@zaindist.pk,Black Tea 500g,two,500",
			"2024-03-05,zain@zaindist.pk,Black Tea 500g,1,Rs 500",
			"2024-03-05,ZAIN@zaindist.pk,black tea 500g,4,0",
		));
		expect((await deliver(messages)).explicitAcks).toEqual(["m0"]);
		expect(await ordersOf(asma.orgId, id)).toEqual([
			{ import_row: 2, order_no: "SO-1078", order_date: "2024-03-05", created_by: asma.userId, quantity: 3, unit_price: "512.50" },
			{ import_row: 9, order_no: "SO-1079", order_date: "2024-03-05", created_by: asma.userId, quantity: 4, unit_price: "0.00" },
		]);
		const status = await statusOf(asma, id);
		expect(status).toMatchObject({ status: "finished", finished: true, total_rows: 8, rows_saved: 2, rows_failed: 6, rows_waiting: 0 });
		expect(Object.fromEntries(status!.failures.map((f) => [f.first_row_numbers[0], f.reason.split(" ").slice(0, 4).join(" ")]))).toEqual({
			3: "order_date is not a", 4: "order_date is in the", 5: "No customer of this", 6: "No product of this", 7: "quantity is not a", 8: "unit_price is not a",
		});
	});

	it("the same message twice, one after the other or at the same moment, saves every order once", async () => {
		const { id, messages } = await start(asma, csvOf(good(11), good(12), "bad,row,here,1,1"));
		const results = await Promise.all([deliver(messages), deliver(messages)]);
		results.push(await deliver(messages, { attempts: 2 }));
		// Every copy is simply done. The unique index alone would also stop a second order, but with
		// an error, and the message would end in the dead-letter queue.
		expect(results.map((result) => result.explicitAcks)).toEqual([["m0"], ["m0"], ["m0"]]);
		expect((await ordersOf(asma.orgId, id)).map((o) => o.quantity)).toEqual([11, 12]);
		expect(await statusOf(asma, id)).toMatchObject({ rows_saved: 2, rows_failed: 1, finished: true });
	});

	it("a database that is down: the message is retried later, and nothing is lost", async () => {
		const { id, messages } = await start(asma, csvOf(good(701)));
		const down = { ...env, HYPERDRIVE: { connectionString: "postgresql://x:x@localhost:1/x" } } as unknown as Parameters<typeof consumeImports>[1];
		const result = await deliver(messages, { stores: down, attempts: 2 });
		expect(result.explicitAcks).toEqual([]);
		// The test tools don't record the delay, only that it is a retry.
		expect(result.retryMessages.map((m) => m.msgId)).toEqual(["m0"]);
		expect(await statusOf(asma, id)).toMatchObject({ status: "running", rows_saved: 0, rows_failed: 0 });
		await deliver(messages);
		expect(await statusOf(asma, id)).toMatchObject({ status: "finished", rows_saved: 1 });
	});

	it("the dead-letter queue: lost rows are marked failed, so the import finishes, and a late copy saves nothing", async () => {
		const { id, messages } = await start(asma, csvOf(...Array.from({ length: 51 }, (_, i) => good(801 + i))));
		await deliver([messages[0]]);
		await deliver(messages, { queue: `${QUEUE}-dlq` }); // the first one too, although its rows were saved
		await deliver(messages);
		const status = await statusOf(asma, id);
		expect(status).toMatchObject({ status: "finished", rows_saved: 50, rows_failed: 1 });
		expect(status!.failures).toEqual([{ reason: expect.stringContaining("after several tries"), rows: 1, first_row_numbers: [52] }]);
	});

	it("a message that isn't ours is dropped, and the one beside it is still done", async () => {
		const { id, messages } = await start(asma, csvOf(good(901)));
		expect((await deliver([{ hello: "world" }, messages[0]])).explicitAcks).toEqual(["m0", "m1"]);
		expect(await ordersOf(asma.orgId, id)).toHaveLength(1);
	});

	it("status: many equal failures are one line, and other people's imports don't exist for you", async () => {
		const { id, messages } = await start(asma, csvOf(...Array.from({ length: 30 }, (_, i) => `2024-03-05,ghost${i}@example.com,Black Tea 500g,1,1`)));
		await deliver(messages);
		const own = await call(asma, "get_import_status"); // no ID: her latest
		expect(own.result?.structuredContent).toMatchObject({ import_id: id, failures: [{ rows: 30, first_row_numbers: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11] }] });
		expect(textOf(own)).toContain("and 20 more");

		const others = await call(bano, "get_import_status", { import_id: id });
		expect(textOf(others)).toBe(textOf(await call(bano, "get_import_status", { import_id: "no-such-import" })));
		// Also not for a colleague in the same company.
		expect(await statusOf(asma, id, "a-colleague")).toBeUndefined();
	});

	it("end to end: the tool, the local queue, the consumer and the status", async () => {
		const started = await call(asma, "bulk_import_orders", { csv: csvOf(...Array.from({ length: 60 }, (_, i) => good(1001 + i)), "2024-03-05,ghost@example.com,Black Tea 500g,1,1") });
		const import_id = started.result?.structuredContent?.import_id;
		let status: Record<string, unknown> | undefined;
		for (let i = 0; i < 20 && !status?.finished; i++) {
			await new Promise((resolve) => setTimeout(resolve, 2000));
			status = (await call(asma, "get_import_status", { import_id })).result?.structuredContent;
		}
		expect(status).toMatchObject({ status: "finished", total_rows: 61, rows_saved: 60, rows_failed: 1 });
	});
});
