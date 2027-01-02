// Which report runs may start, and for whom: one at a time for each year, never for a user who was
// removed, and never in another company. Also a run that Cloudflare never got.
import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../db/seed-demo.ts";
import { withDb } from "../src/db.ts";
import { startReport, yearPeriod } from "../src/reports.ts";
import { connectTestUser, type TestUser } from "./auth-helpers.ts";
import { call, removeCompanies, textOf } from "./mcp-helpers.ts";
import { closeRuns, envelope, lineOf, owner, publish, removeMember, startFor, statusOf, writeDown } from "./report-helpers.ts";

describe.skipIf(env.OWNER_DATABASE_URL === "")("report runs", () => {
	let asma: TestUser;
	let bano: TestUser; // another company
	beforeAll(async () => {
		[asma, bano] = await Promise.all([connectTestUser("asma.runs@example.com"), connectTestUser("bano.runs@example.com")]);
		await Promise.all([asma, bano].map((user) => withDb(env.OWNER_DATABASE_URL, (db) => copyDemoData(db, user.orgId))));
	});
	afterEach(() => closeRuns(asma, bano));
	afterAll(async () => {
		if (asma && bano) await removeCompanies([asma.orgId, bano.orgId]);
	});

	it("four calls for one year at the same moment start one run", async () => {
		const started = await Promise.all(Array.from({ length: 4 }, () => startFor(bano)));
		expect(new Set(started.map((s) => s.run_id)).size).toBe(1);
		expect(started.filter((s) => !s.already_running)).toHaveLength(1);
		await publish(bano, started[0]!.run_id);
	});

	it("a year without orders is refused, and nothing is written down", async () => {
		const reply = await call(asma, "start_sales_report", { year: 2019 });
		expect(reply.result?.isError).toBe(true);
		expect(textOf(reply)).toContain("no orders in 2019");
		expect((await owner("SELECT 1 FROM sales_reports WHERE org_id = $1 AND from_month = '2019-01'", [asma.orgId])).rows).toEqual([]);
	});

	it("a run Cloudflare never got: the status says so, and asking again starts that same run", async () => {
		const runId = await writeDown(bano, 2026, "5 minutes");
		expect(await statusOf(bano, runId)).toMatchObject({ status: "failed" });
		expect(await startFor(bano)).toMatchObject({ run_id: runId });
		await publish(bano, runId);
	});

	it("Cloudflare refuses to start it: the line is failed, not left running", async () => {
		const broken = { create: async () => { throw new Error("no"); }, get: async () => { throw new Error("no"); } } as unknown as Env["SALES_REPORTS"];
		const tenant = { orgId: asma.orgId, userId: asma.userId, role: "admin", tier: "shared", database: "HYPERDRIVE" } as const;
		await expect(startReport((work) => withDb(env.OWNER_DATABASE_URL, work), broken, tenant, yearPeriod(2026))).rejects.toThrow("no");
		expect(await statusOf(asma)).toMatchObject({ status: "failed", stopped_reason: "The report could not be started." });
	});

	it("a user removed while the run works: it stops before the next step and nothing is saved", async () => {
		const runId = await writeDown(bano);
		await using run = await introspectWorkflowInstance(env.SALES_REPORTS, runId);
		// "prepare" went well; then the user was removed.
		await run.modify((m) => m.mockStepResult({ name: "prepare" }, { stop: false, value: { period: yearPeriod(2026), last: "999999999", pages: 2, currency: "PKR" } }));
		const putBack = await removeMember(bano);
		await env.SALES_REPORTS.create({ id: runId, params: envelope(bano) });
		await run.waitForStatus("complete");
		await putBack();
		expect(await run.getOutput()).toEqual({ published: false });
		expect(await lineOf(runId)).toMatchObject({ status: "refused", report: null, stopped_reason: "The user who started this report is no longer a member of the company." });
	});

	it("another company's run doesn't exist for you, and an envelope can't reach into it", async () => {
		const runId = await writeDown(asma);
		await using run = await introspectWorkflowInstance(env.SALES_REPORTS, runId);
		await env.SALES_REPORTS.create({ id: runId, params: envelope(bano) }); // Asma's run, Bano's name
		await run.waitForStatus("complete");
		expect(await run.getOutput()).toEqual({ published: false });
		expect(await lineOf(runId)).toMatchObject({ status: "running", report: null, current_step: "waiting to start" });

		const theirs = await call(bano, "get_report_status", { run_id: runId });
		expect(theirs.result?.isError).toBe(true);
		expect(textOf(theirs)).toBe(textOf(await call(bano, "get_report_status", { run_id: "no-such-run" })));
	});
});
