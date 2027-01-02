// The yearly report: the sums, the Workflow's steps, and the two tools. The Workflow runs for real in
// the local runtime; where a test needs a failure, it makes one step fail.
import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../db/seed-demo.ts";
import { withDb } from "../src/db.ts";
import { saveReport } from "../src/report-workflow.ts";
import { computeReport, type ReportLine, yearPeriod } from "../src/reports.ts";
import { connectTestUser, type TestUser } from "./auth-helpers.ts";
import { call, removeCompanies, textOf } from "./mcp-helpers.ts";
import { closeRuns, envelope, lineOf, publish, reaches, startFor, statusOf, writeDown } from "./report-helpers.ts";

const line = (order_id: string, month: string, customer_id: string, product: string, quantity: number, cents: number): ReportLine => ({
	order_id, month, customer_id, customer: "Same Name", product_id: product, product, quantity, cents,
});

it("the sums: orders are counted once, cents are exact, and equal names stay two customers", () => {
	const report = computeReport(yearPeriod(2026), "PKR", [
		line("1", "2026-02", "c1", "Tea", 1, 10), line("1", "2026-02", "c1", "Rice", 2, 20), line("2", "2026-01", "c2", "Tea", 3, 70),
	]);
	expect(report.total).toEqual({ orders: 2, units: 6, revenue: 1 });
	expect(report.by_month.map((m) => [m.name, m.orders, m.revenue])).toEqual([["2026-01", 1, 0.7], ["2026-02", 1, 0.3]]);
	expect(report.by_product.map((p) => [p.name, p.orders, p.revenue])).toEqual([["Tea", 2, 0.8], ["Rice", 1, 0.2]]);
	expect(report.by_customer.map((c) => c.revenue)).toEqual([0.7, 0.3]);
	expect(computeReport(yearPeriod(2026), "PKR", [])).toMatchObject({ total: { orders: 0, units: 0, revenue: 0 }, by_month: [] });
});

describe.skipIf(env.OWNER_DATABASE_URL === "")("the report Workflow", () => {
	let asma: TestUser;
	beforeAll(async () => {
		asma = await connectTestUser("asma.reports@example.com");
		await withDb(env.OWNER_DATABASE_URL, (db) => copyDemoData(db, asma.orgId));
	});
	afterEach(() => closeRuns(asma));
	afterAll(async () => {
		if (asma) await removeCompanies([asma.orgId]);
	});

	it("end to end: a run ID at once, then a report that agrees with get_sales_summary", async () => {
		const { run_id } = await startFor(asma);
		const status = await reaches(asma, run_id, "waiting_for_approval");
		const summary = (await call(asma, "get_sales_summary", { group_by: "customer", from: "2026-01-01", to: "2026-12-31", limit: 50 })).result!.structuredContent as { total: unknown; rows: unknown[] };
		expect(status).toMatchObject({ finished: false, period: "2026", started_by_you: true, stopped_reason: null, summary: { currency: "PKR", total: { orders: 77, revenue: 790555 } } });
		const { report } = await lineOf(run_id);
		expect(report.total).toEqual(summary.total);
		expect(report.by_customer).toEqual(summary.rows);
		expect(report.by_month).toHaveLength(12);
		// 77 orders are more than one page of 50.
		expect(textOf(await call(asma, "get_report_status"))).toContain("ready but NOT published");
		expect(await publish(asma, run_id)).toMatchObject({ finished: true, summary: { total: { revenue: 790555 } } });
	});

	it("a step that fails is tried again until it works", async () => {
		await using runs = await introspectWorkflow(env.SALES_REPORTS);
		await runs.modifyAll(async (m) => {
			await m.disableRetryDelays();
			await m.mockStepError({ name: "read orders, page 2" }, new Error("down"), 3);
		});
		const { run_id } = await startFor(asma);
		await publish(asma, run_id);
		expect((await lineOf(run_id)).report.total).toMatchObject({ orders: 77, revenue: 790555 });
	});

	it("a step that never works: the run is failed with a reason, and a new one can start", async () => {
		const first = await (async () => {
			await using runs = await introspectWorkflow(env.SALES_REPORTS);
			await runs.modifyAll(async (m) => {
				await m.disableRetryDelays();
				await m.mockStepError({ name: "read orders, page 2" }, new Error("down"));
			});
			const { run_id } = await startFor(asma);
			await (await runs.get())[0]!.waitForStatus("errored");
			return run_id;
		})();
		expect(await statusOf(asma, first)).toMatchObject({ status: "failed", finished: true, summary: null, stopped_reason: expect.stringContaining("several tries") });
		const again = await startFor(asma);
		expect(again).toMatchObject({ already_running: false });
		expect(again.run_id).not.toBe(first);
		await publish(asma, again.run_id);
	});

	it("saving twice, as after a lost answer, keeps the first report and still says so", async () => {
		const job = { envelope: envelope(asma), runId: await writeDown(asma, 2025) };
		const report = (units: number) => ({ ...computeReport(yearPeriod(2025), "PKR", []), total: { orders: 1, units, revenue: 1 } });
		expect(await saveReport(env, job, report(1))).toBe(true);
		expect(await saveReport(env, job, report(2))).toBe(true);
		expect((await lineOf(job.runId)).report.total.units).toBe(1);
	});
});
