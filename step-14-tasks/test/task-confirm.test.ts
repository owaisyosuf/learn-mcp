// A report of more than a year: the task asks the user first. Who may answer, and what happens with a
// no, without an answer, and when the user is removed while the task waits.
import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { readAnswer } from "../src/report-workflow.ts";
import type { TestUser } from "./auth-helpers.ts";
import { call, removeCompanies, textOf } from "./mcp-helpers.ts";
import { closeRuns, envelope, lineOf, removeMember } from "./report-helpers.ts";
import { answerTask, appOf, connectThree, LONG, taskIdFor, TASKS_AND_FORMS, taskUntil, YES } from "./task-helpers.ts";

const MESSAGE = "The report for 2025-07 to 2026-12 covers 18 months and 77 orders. That is more than a year. Do you want to make it?";

describe.skipIf(env.OWNER_DATABASE_URL === "")("confirming a long report", () => {
	let asma: TestUser;
	let bilal: TestUser;
	let bano: TestUser;
	beforeAll(async () => {
		({ asma, bilal, bano } = await connectThree("confirm"));
	});
	afterEach(() => closeRuns(asma));
	afterAll(async () => {
		if (asma && bano) await removeCompanies([asma.orgId, bano.orgId]);
	});

	it("the official client library shows the question, sends the yes and gets the report", async () => {
		const asked: unknown[] = [];
		const app = appOf(asma, async (request) => {
			asked.push(request);
			return YES as never;
		});
		const { outcome } = await (await app.callTool("generate_sales_report", LONG)).settle();
		await app.close();
		expect(asked).toMatchObject([{ kind: "elicitation", params: { mode: "form", message: MESSAGE } }]);
		expect(outcome).toMatchObject({ status: "completed", result: { structuredContent: { status: "waiting_for_approval", summary: { total: { orders: 77, revenue: 790555 } } } } });
	});

	it("nothing is made before the yes, and answers to other questions change nothing", async () => {
		const taskId = await taskIdFor(asma, LONG, TASKS_AND_FORMS);
		await answerTask(asma, taskId, YES, "something_else");
		const task = await taskUntil(asma, taskId, () => true);
		expect(task).toMatchObject({ status: "input_required", inputRequests: { confirm_size: { method: "elicitation/create", params: { message: MESSAGE } } } });
		expect((await answerTask(asma, taskId, { action: "maybe" })).error).toMatchObject({ code: -32602 });
		expect(textOf(await call(bilal, "get_report_status", { run_id: taskId }))).toContain("waits until the user who asked for it confirms");
		expect(textOf(await call(asma, "approve_report", { run_id: taskId }))).toContain("nothing to approve yet");
		expect(await lineOf(taskId)).toMatchObject({ status: "needs_confirmation", report: null });
	});

	it.each([
		["declines", { action: "decline" }],
		["closes the form", { action: "cancel" }],
		["unticks the box", { action: "accept", content: { make_report: false } }],
		["sends an empty form", { action: "accept" }],
	])("the user %s: the task is cancelled, and a later yes changes nothing", async (_, answer) => {
		const taskId = await taskIdFor(asma, LONG, TASKS_AND_FORMS);
		expect((await answerTask(asma, taskId, answer)).result).toMatchObject({ resultType: "complete" });
		await answerTask(asma, taskId, YES);
		expect(await taskUntil(asma, taskId, (task) => task.status !== "working")).toMatchObject({ status: "cancelled", statusMessage: "The user decided not to make a report of this size." });
	});

	it("no answer in time: cancelled", async () => {
		await using runs = await introspectWorkflow(env.SALES_REPORTS);
		await runs.modifyAll((m) => m.forceEventTimeout({ name: "wait for the user's answer" }));
		const taskId = await taskIdFor(asma, LONG, TASKS_AND_FORMS);
		expect(await taskUntil(asma, taskId, (task) => task.status === "cancelled")).toMatchObject({ statusMessage: "The user did not confirm the size within 1 hour." });
	});

	it("the user says yes and is removed before the Workflow reads it: cancelled, and nothing is made", async () => {
		await using runs = await introspectWorkflow(env.SALES_REPORTS);
		// Reading the answer fails once, and is tried again 10 seconds later.
		await runs.modifyAll((m) => m.mockStepError({ name: "read the answer" }, new Error("down"), 1));
		const taskId = await taskIdFor(asma, LONG, TASKS_AND_FORMS);
		await answerTask(asma, taskId, YES);
		const putBack = await removeMember(asma);
		try {
			await (await runs.get())[0]!.waitForStatus("complete");
		} finally {
			await putBack();
		}
		expect(await lineOf(taskId)).toMatchObject({ status: "cancelled", report: null, stopped_reason: "The user who asked for this report is no longer a member of the company." });
	});

	it("an answer from a colleague or another company is refused, even if it reaches the run", async () => {
		await using runs = await introspectWorkflow(env.SALES_REPORTS);
		const ask = () => taskIdFor(asma, LONG, TASKS_AND_FORMS);
		for (const user of [bilal, bano]) {
			const taskId = await ask();
			expect(await readAnswer(env, { envelope: envelope(asma), runId: taskId }, { ...envelope(user), confirmed: true })).toBe(false);
			expect(await lineOf(taskId)).toMatchObject({ status: "cancelled", stopped_reason: "The answer did not come from the user who asked for this report." });
		}
		// Read twice, as after a lost answer: still yes.
		const taskId = await ask();
		const job = { envelope: envelope(asma), runId: taskId };
		const yes = { ...envelope(asma), confirmed: true };
		expect([await readAnswer(env, job, yes), await readAnswer(env, job, yes)]).toEqual([true, true]);
	});
});
