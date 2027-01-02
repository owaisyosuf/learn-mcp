// generate_sales_report as a task: the ticket at once, the report at the end, and nobody else's
// ticket. The app in these tests is the official Tasks client library, so its rules are checked too.
import { isCreateTaskResultV2, isDetailedTaskV2 } from "@modelcontextprotocol/ext-tasks/core/v2";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { TASKS_EXTENSION } from "../src/tasks.ts";
import type { TestUser } from "./auth-helpers.ts";
import { call, removeCompanies, send, textOf, type ToolReply } from "./mcp-helpers.ts";
import { approve, closeRuns, owner, reaches, statusOf } from "./report-helpers.ts";
import { appOf, connectThree, H1, TASKS, taskOf, ticketFor } from "./task-helpers.ts";

describe.skipIf(env.OWNER_DATABASE_URL === "")("reports as tasks", () => {
	let asma: TestUser;
	let bilal: TestUser; // a member of Asma's company
	let bano: TestUser; // another company
	beforeAll(async () => {
		({ asma, bilal, bano } = await connectThree("tasks"));
	});
	afterEach(() => closeRuns(asma));
	afterAll(async () => {
		if (asma && bano) await removeCompanies([asma.orgId, bano.orgId]);
	});

	it("says that it supports tasks", async () => {
		const { result } = (await send(asma, "server/discover", {})) as { result: { capabilities: { extensions: Record<string, unknown> } } };
		expect(result.capabilities.extensions).toMatchObject({ [TASKS_EXTENSION]: {} });
	});

	it("a ticket at once, a status while it works, and the report in the finished task", async () => {
		const ticket = (await ticketFor(asma)).result!;
		expect(isCreateTaskResultV2(ticket), JSON.stringify(ticket)).toBe(true);
		expect(ticket).toMatchObject({ resultType: "task", status: "working", ttlMs: null });
		const taskId = ticket.taskId as string;

		let task: Record<string, unknown> = {};
		for (let i = 0; i < 40 && task.status !== "completed"; i++) {
			task = (await taskOf(asma, taskId)).result!;
			expect(isDetailedTaskV2(task), JSON.stringify(task)).toBe(true);
			if (task.status === "working") {
				expect(task).not.toHaveProperty("result");
				await new Promise((resolve) => setTimeout(resolve, 1000));
			}
		}
		const summary = (await call(asma, "get_sales_summary", { group_by: "month", from: "2026-01-01", to: "2026-06-30", limit: 50 })).result!.structuredContent as { total: unknown };
		expect(task).toMatchObject({
			resultType: "complete",
			taskId,
			result: { structuredContent: { period: "2026-01 to 2026-06", status: "waiting_for_approval", summary: { total: summary.total } } },
		});
		// The two ways of asking agree.
		expect((task.result as { structuredContent: unknown }).structuredContent).toEqual(await statusOf(asma, taskId));
		// The approval is a separate step, and the ticket still works after it.
		await approve(asma, taskId);
		await reaches(asma, taskId, "published");
		expect((await taskOf(asma, taskId)).result).toMatchObject({ status: "completed", result: { structuredContent: { status: "published" } } });
	});

	it("the official client library waits for the report by itself", async () => {
		const app = appOf(asma);
		const execution = await app.callTool("generate_sales_report", { from_month: "2026-07", to_month: "2026-07" });
		expect(execution.kind).toBe("task");
		const { outcome } = await execution.settle();
		await app.close();
		expect(outcome, outcome.status === "failed" ? JSON.stringify([outcome.error.message, String(outcome.error.cause), outcome.error]) : "").toMatchObject({ status: "completed", result: { structuredContent: { period: "2026-07", status: "waiting_for_approval" } } });
	});

	it("an app without tasks gets an ordinary answer with a run ID, and never a ticket", async () => {
		const reply = await call(asma, "generate_sales_report", H1);
		expect(reply.result?.isError, textOf(reply)).toBeFalsy();
		expect(reply.result).not.toHaveProperty("taskId");
		const { run_id, status } = reply.result!.structuredContent as { run_id: string; status: string };
		expect(status).toBe("running");
		expect((await taskOf(asma, run_id, {})).error).toMatchObject({ code: -32021, data: { requiredCapabilities: TASKS } });
		expect(await reaches(asma, run_id, "waiting_for_approval")).toMatchObject({ run_id });
	});

	it("only the user who started it can use the ticket", async () => {
		const taskId = (await ticketFor(asma)).result!.taskId as string;
		const [colleague, otherCompany, invented] = await Promise.all([taskOf(bilal, taskId), taskOf(bano, taskId), taskOf(bano, crypto.randomUUID())]);
		expect(invented.error).toMatchObject({ code: -32602, message: "Task not found." });
		expect(colleague.error).toEqual(invented.error);
		expect(otherCompany.error).toEqual(invented.error);
		// A colleague who asks for the same period is told about the open run, without a ticket for it.
		const same = (await ticketFor(bilal)) as ToolReply;
		expect(same.result).not.toHaveProperty("taskId");
		expect(same.result?.structuredContent).toMatchObject({ run_id: taskId, started_by_you: false });
	});

	it("the same period twice gives the same ticket; another period gives its own", async () => {
		const [one, two, other] = await Promise.all([ticketFor(asma), ticketFor(asma), ticketFor(asma, { from_month: "2026-07", to_month: "2026-07" })]);
		expect(one.result!.taskId).toBe(two.result!.taskId);
		expect(other.result!.taskId).not.toBe(one.result!.taskId);
	});

	it("a run that ended without a report is a finished task with an error in it", async () => {
		const taskId = (await ticketFor(asma)).result!.taskId as string;
		await owner("UPDATE sales_reports SET status = 'failed', stopped_reason = 'Out of paper.' WHERE run_id = $1", [taskId]);
		const task = (await taskOf(asma, taskId)).result!;
		expect(isDetailedTaskV2(task)).toBe(true);
		expect(task).toMatchObject({ status: "completed", result: { isError: true, structuredContent: { stopped_reason: "Out of paper." } } });
	});

	it.each([
		[{ from_month: "2026-06", to_month: "2026-01" }, "wrong way round"],
		[{ from_month: "2025-01", to_month: "2026-06" }, "18 months, and this app can't ask"],
		[{ from_month: "2019-01", to_month: "2019-03" }, "no orders in 2019-01 to 2019-03"],
		[{ from_month: "2026-13", to_month: "2026-13" }, "YYYY-MM"],
	])("refuses %j, with no ticket and nothing written down", async (args, words) => {
		const reply = (await ticketFor(asma, args)) as ToolReply;
		expect(reply.result?.isError).toBe(true);
		expect(reply.result).not.toHaveProperty("taskId");
		expect(textOf(reply)).toContain(words);
		const { rows } = await owner("SELECT 1 FROM sales_reports WHERE org_id = $1 AND from_month = $2 AND to_month = $3", [asma.orgId, args.from_month, args.to_month]);
		expect(rows).toEqual([]);
	});
});
