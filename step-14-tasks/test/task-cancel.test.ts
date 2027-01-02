// Watching a report task work, and cancelling it: the Workflow run is really terminated, nothing is
// saved, and nobody else can cancel it.
import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { TestUser } from "./auth-helpers.ts";
import { removeCompanies } from "./mcp-helpers.ts";
import { closeRuns, lineOf, reaches, statusOf } from "./report-helpers.ts";
import { answerTask, cancelTask, connectThree, H1, LONG, taskIdFor, TASKS_AND_FORMS, taskOf, taskUntil, ticketFor, YES } from "./task-helpers.ts";

const stateOf = async (runId: string) => (await (await env.SALES_REPORTS.get(runId)).status()).status;

describe.skipIf(env.OWNER_DATABASE_URL === "")("watching and cancelling a task", () => {
	let asma: TestUser;
	let bilal: TestUser;
	let bano: TestUser;
	beforeAll(async () => {
		({ asma, bilal, bano } = await connectThree("cancel"));
	});
	afterEach(() => closeRuns(asma));
	afterAll(async () => {
		if (asma && bano) await removeCompanies([asma.orgId, bano.orgId]);
	});

	it("shows its progress; only its own user can cancel it; then the Workflow is terminated and nothing is saved", async () => {
		await using runs = await introspectWorkflow(env.SALES_REPORTS);
		// Fails three times, and is tried again after 10, 20 and 40 seconds, so the run stands still
		// long enough to look at it.
		await runs.modifyAll((m) => m.mockStepError({ name: "compute totals" }, new Error("down"), 3));
		const taskId = await taskIdFor(asma, { from_month: "2026-01", to_month: "2026-12" });
		await taskUntil(asma, taskId, (task) => task.status === "working" && task.statusMessage === "reading orders, page 2 of 2");

		const invented = await cancelTask(bano, crypto.randomUUID());
		expect(invented.error).toMatchObject({ code: -32602, message: "Task not found." });
		const byOthers = await Promise.all([cancelTask(bilal, taskId), cancelTask(bano, taskId), answerTask(bilal, taskId, YES), answerTask(bano, taskId, YES)]);
		for (const reply of byOthers) {
			expect(reply.error).toEqual(invented.error);
		}
		expect((await taskOf(asma, taskId)).result).toMatchObject({ status: "working" });

		expect((await cancelTask(asma, taskId)).result).toMatchObject({ resultType: "complete" });
		const task = await taskUntil(asma, taskId, () => true);
		expect(task).toMatchObject({ status: "cancelled", statusMessage: "The user cancelled it." });
		expect(task).not.toHaveProperty("result");
		expect(await stateOf(taskId)).toBe("terminated");
		// Cancelling twice is harmless, and the old tool says the same.
		expect((await cancelTask(asma, taskId)).error).toBeUndefined();
		expect(await statusOf(asma, taskId)).toMatchObject({ status: "cancelled", finished: true, summary: null });
		expect(await lineOf(taskId)).toMatchObject({ status: "cancelled", report: null });
		// The period is free again.
		expect((await ticketFor(asma, { from_month: "2026-01", to_month: "2026-12" })).result!.taskId).not.toBe(taskId);
	});

	it("a report that is made already can't be cancelled", async () => {
		const taskId = await taskIdFor(asma, H1);
		await reaches(asma, taskId, "waiting_for_approval");
		expect((await cancelTask(asma, taskId)).error).toBeUndefined();
		expect((await taskOf(asma, taskId)).result).toMatchObject({ status: "completed" });
		expect(await statusOf(asma, taskId)).toMatchObject({ status: "waiting_for_approval" });
		expect(await stateOf(taskId)).not.toBe("terminated");
	});

	it("a task can be cancelled while it waits for the user's answer", async () => {
		const taskId = await taskIdFor(asma, LONG, TASKS_AND_FORMS);
		expect((await cancelTask(asma, taskId)).error).toBeUndefined();
		expect(await stateOf(taskId)).toBe("terminated");
		// Too late: the answer changes nothing.
		expect((await answerTask(asma, taskId, YES)).error).toBeUndefined();
		expect((await taskOf(asma, taskId)).result).toMatchObject({ status: "cancelled" });
	});
});
