// bulk_import_orders: reading the CSV, and starting an import. The queue's consumer has its own tests.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CsvProblem, parseCsv } from "../src/csv.ts";
import { forTenant, withDb } from "../src/db.ts";
import { type ImportMessage, MAX_IMPORT_ROWS, QueueProblem, readImport, startImport } from "../src/imports.ts";
import { tenantDatabase } from "../src/router.ts";
import { loadTenant, type TenantContext } from "../src/tenant.ts";
import { connectTestUser, type TestUser } from "./auth-helpers.ts";
import { call, removeCompanies, textOf, toolInputs } from "./mcp-helpers.ts";

const HEADER = "order_date,customer_email,product,quantity,unit_price";
const line = (n: number) => `2025-01-05,bilal@example.com,Black Tea 500g,${n},900`;
const csvOf = (count: number, first = 1) => [HEADER, ...Array.from({ length: count }, (_, i) => line(first + i))].join("\n");

describe("reading the CSV", () => {
	it("handles quotes, commas, Windows line ends, a BOM and empty lines, and numbers rows as a spreadsheet does", () => {
		expect(parseCsv('\uFEFFa,b\r\n"Khan, Sons","the ""big"" one"\r\n\r\n x , y ')).toEqual([
			{ row: 1, cells: ["a", "b"] },
			{ row: 2, cells: ["Khan, Sons", 'the "big" one'] },
			{ row: 4, cells: ["x", "y"] },
		]);
		expect(() => parseCsv('a,b\n"open,b')).toThrow("row 2");
	});

	it("takes the columns in any order, and refuses a missing, extra or repeated one", () => {
		expect(readImport("Product,quantity,unit_price,order_date,customer_email\nTea,2,900,2025-01-05,a@b.pk").rows).toEqual([
			{ row: 2, order_date: "2025-01-05", customer_email: "a@b.pk", product: "Tea", quantity: "2", unit_price: "900" },
		]);
		for (const header of ["order_date,customer_email,product,quantity", `${HEADER},city`, "order_date,order_date,product,quantity,unit_price", ""]) {
			expect(() => readImport(`${header}\n${line(1)}`), header).toThrow(CsvProblem);
		}
	});

	it("refuses an empty file, too many rows and too many bytes", () => {
		expect(() => readImport(HEADER)).toThrow("no orders");
		expect(readImport(csvOf(MAX_IMPORT_ROWS)).rows).toHaveLength(MAX_IMPORT_ROWS);
		expect(() => readImport(csvOf(MAX_IMPORT_ROWS + 1))).toThrow("at most 500");
		// Counted in bytes: these are 40,000 characters, but 120,000 bytes.
		expect(() => readImport(`${HEADER}\n${"چ".repeat(60_000)}`)).toThrow("larger than 100 KB");
	});

	it("a row that can't be read fails alone, with its reason", () => {
		const { rows, unreadable } = readImport([HEADER, line(1), "2025-01-05,a@b.pk,Tea", `2025-01-05,a@b.pk,${"x".repeat(201)},1,1`, '2025-01-05,a@b.pk,"Te\na",1,1', line(2)].join("\n"));
		expect(rows.map((r) => r.quantity)).toEqual(["1", "2"]);
		expect(unreadable.map((f) => [f.row, f.reason.slice(0, 20)])).toEqual([[3, "It has 3 columns ins"], [4, "A value is longer th"], [5, "A value contains a l"]]);
	});
});

describe.skipIf(env.OWNER_DATABASE_URL === "")("starting an import", () => {
	let asma: TestUser;
	let bano: TestUser; // another company
	let tenant: TenantContext;
	const db = <T>(work: Parameters<typeof forTenant<T>>[1]) => forTenant(tenantDatabase(env, tenant), work);
	const saved = (orgId: string) =>
		withDb(env.OWNER_DATABASE_URL, async (owner) =>
			(await owner.query("SELECT import_id, created_by, status, total_rows FROM imports WHERE org_id = $1 ORDER BY created_at", [orgId])).rows,
		);
	// Stands in for the queue, so the test can read what was sent.
	const fakeQueue = (fail = false) => {
		const sent: ImportMessage[] = [];
		const sendBatch = async (messages: Iterable<{ body: ImportMessage }>) => {
			if (fail) throw new Error("queue is down");
			sent.push(...Array.from(messages, (m) => m.body));
			return undefined as never;
		};
		return { sent, sendBatch };
	};

	beforeAll(async () => {
		[asma, bano] = await Promise.all([connectTestUser("asma.imports@example.com"), connectTestUser("bano.imports@example.com")]);
		const result = await loadTenant(env, asma);
		if (!result.ok) throw new Error(result.reason);
		tenant = result.tenant;
	});
	afterAll(async () => {
		if (asma && bano) await removeCompanies([asma.orgId, bano.orgId]);
	});

	it("sends 50 rows a message, each with the envelope and no role, and records unreadable rows at once", async () => {
		const queue = fakeQueue();
		const started = await startImport(db, queue, tenant, `${csvOf(120)}\nbroken`);
		expect(started).toMatchObject({ total_rows: 121, rows_queued: 120, rows_failed: 1, already_imported: false });
		expect(queue.sent.map((m) => m.rows.length)).toEqual([50, 50, 20]);
		for (const message of queue.sent) {
			expect(message.importId).toBe(started.import_id);
			expect(message.envelope).toEqual({ orgId: asma.orgId, userId: asma.userId, requestId: expect.any(String) });
		}
		expect(queue.sent.flatMap((m) => m.rows.map((r) => r.row))).toEqual(Array.from({ length: 120 }, (_, i) => i + 2));
		const failures = await db(async (client) => (await client.query("SELECT row_no, reason FROM import_failures WHERE import_id = $1", [started.import_id])).rows);
		expect(failures).toEqual([{ row_no: 122, reason: expect.stringContaining("1 columns") }]);
	});

	it("the same file again, even at the same moment, is one import", async () => {
		const queue = fakeQueue();
		const both = await Promise.all([startImport(db, queue, tenant, csvOf(3, 1000)), startImport(db, queue, tenant, csvOf(3, 1000).replaceAll("\n", "\r\n"))]);
		expect(both[0].import_id).toBe(both[1].import_id);
		expect(both.filter((s) => s.already_imported)).toHaveLength(1);
		expect(queue.sent).toHaveLength(1);
	});

	it("if the queue is down the import is marked as never started, and the file can be sent again", async () => {
		const csv = csvOf(2, 2000);
		const error = await startImport(db, fakeQueue(true), tenant, csv).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(QueueProblem);
		expect(error).toMatchObject({ stopped: true });
		expect((await saved(asma.orgId)).find((i) => i.import_id === (error as QueueProblem).importId)).toMatchObject({ status: "not_started" });
		expect(await startImport(db, fakeQueue(), tenant, csv)).toMatchObject({ already_imported: false });
	});

	it("through /mcp: answers with an ID, says it is not saved yet, and takes no ID as input", async () => {
		const reply = await call(asma, "bulk_import_orders", { csv: csvOf(2, 3000) });
		expect(reply.result?.isError, textOf(reply)).toBeFalsy();
		const id = reply.result?.structuredContent?.import_id as string;
		expect(textOf(reply)).toContain(id);
		expect(textOf(reply)).toContain("not saved yet");
		expect((await saved(asma.orgId)).find((i) => i.import_id === id)).toMatchObject({ created_by: asma.userId, status: "running", total_rows: 2 });
		expect((await toolInputs(asma)).find((t) => t.name === "bulk_import_orders")?.inputs).toEqual(["csv"]);

		// Another company sending the same file gets its own import, not the ID of Asma's.
		const other = await call(bano, "bulk_import_orders", { csv: csvOf(2, 3000) });
		expect(other.result?.structuredContent).toMatchObject({ already_imported: false });
		expect(other.result?.structuredContent?.import_id).not.toBe(id);
	});

	it("a wrong header and a member are refused, and nothing is saved", async () => {
		const before = (await saved(bano.orgId)).length;
		expect(textOf(await call(bano, "bulk_import_orders", { csv: "date,who\n1,2" }))).toMatch(/exactly these columns.*Nothing was saved\.$/);
		await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?1").bind(bano.userId).run();
		expect(textOf(await call(bano, "bulk_import_orders", { csv: csvOf(1, 4000) }))).toContain("only company admins can import orders");
		expect(await saved(bano.orgId)).toHaveLength(before);
	});
});
