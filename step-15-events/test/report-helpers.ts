// Shared by the tests of the yearly report: writing a run down, starting one, and looking at it.
import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect } from "vitest";
import { withDb } from "../src/db.ts";
import { computeReport, yearPeriod } from "../src/reports.ts";
import type { TestUser } from "./auth-helpers.ts";
import { call, textOf } from "./mcp-helpers.ts";

export const envelope = (user: TestUser) => ({ orgId: user.orgId, userId: user.userId, requestId: "test" });
export const owner = (sql: string, values: unknown[]) => withDb(env.OWNER_DATABASE_URL, (db) => db.query(sql, values));
export const lineOf = async (runId: string) => (await owner("SELECT * FROM sales_reports WHERE run_id = $1", [runId])).rows[0];
// A line in Neon with no Workflow yet, so a test decides what the Workflow meets.
export const writeDown = async (user: TestUser, year = 2026, age = "0 minutes") => {
	const runId = crypto.randomUUID();
	await owner("INSERT INTO sales_reports (org_id, run_id, created_by, from_month, to_month, created_at) VALUES ($1, $2, $3, $4 || '-01', $4 || '-12', now() - $5::interval)", [user.orgId, runId, user.userId, String(year), age]);
	return runId;
};
export const statusOf = async (user: TestUser, run_id?: string) => (await call(user, "get_report_status", run_id ? { run_id } : {})).result?.structuredContent;
// Looks until the run has the status a test waits for. Any other end is an error, with its reason.
export const reaches = async (user: TestUser, run_id: string, wanted: string) => {
	for (let i = 0; i < 40; i++) {
		const status = await statusOf(user, run_id);
		if (status?.status === wanted) return status;
		if (status?.finished) throw new Error(`the report is ${status.status}: ${status.stopped_reason}`);
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
	throw new Error(`the report never was ${wanted}`);
};
export const startFor = async (user: TestUser, year = 2026) => {
	const reply = await call(user, "start_sales_report", { year });
	expect(reply.result?.isError, textOf(reply)).toBeFalsy();
	return reply.result!.structuredContent as { run_id: string; already_running: boolean };
};
// Waits until the report is ready, approves it and waits until it is published, so another can start.
export const publish = async (user: TestUser, run_id: string) => {
	await reaches(user, run_id, "waiting_for_approval");
	const reply = await call(user, "approve_report", { run_id });
	expect(reply.result?.isError, textOf(reply)).toBeFalsy();
	return reaches(user, run_id, "published");
};
// After each test: a run it left open would block the next test's run of the same period, and one
// failing test would look like many.
export const closeRuns = (...users: TestUser[]) =>
	owner("UPDATE sales_reports SET status = 'failed', stopped_reason = 'the test is over' WHERE org_id = ANY($1) AND status IN ('running', 'waiting_for_approval')", [users.map((user) => user.orgId)]);
// Takes a user out of their company, as remove_member does, and gives back a way to undo it.
export const removeMember = async (user: TestUser) => {
	const where = "WHERE userId = ?1 AND organizationId = ?2";
	const member = await env.AUTH_DB.prepare(`SELECT * FROM member ${where}`).bind(user.userId, user.orgId).first<Record<string, unknown>>();
	await env.AUTH_DB.prepare(`DELETE FROM member ${where}`).bind(user.userId, user.orgId).run();
	const columns = Object.keys(member!);
	return () => env.AUTH_DB.prepare(`INSERT INTO member (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).bind(...Object.values(member!)).run();
};
export const approve = (user: TestUser, run_id: string) => call(user, "approve_report", { run_id });

// A report that is ready, and a Workflow that gets there without reading any order.
export const ready = async (starter: TestUser) => {
	const runId = await writeDown(starter);
	const report = computeReport(yearPeriod(2026), "PKR", []);
	await owner("UPDATE sales_reports SET status = 'waiting_for_approval', report = $2 WHERE run_id = $1", [runId, JSON.stringify(report)]);
	const run = await introspectWorkflowInstance(env.SALES_REPORTS, runId);
	await run.modify(async (m) => {
		await m.mockStepResult({ name: "prepare" }, { stop: false, value: { period: yearPeriod(2026), last: "0", pages: 1, currency: "PKR" } });
		await m.mockStepResult({ name: "read orders, page 1" }, { stop: false, value: { lines: [], next: null } });
		await m.mockStepResult({ name: "save the report" }, true);
	});
	return { runId, run, begin: () => env.SALES_REPORTS.create({ id: runId, params: envelope(starter) }) };
};
