// Shared by the tests of reports as tasks: an app that supports Tasks, and the people in them.
import { withTasks, type WithTasksOptions } from "@modelcontextprotocol/ext-tasks/client";
import { isDetailedTaskV2 } from "@modelcontextprotocol/ext-tasks/core/v2";
import { env } from "cloudflare:workers";
import { expect } from "vitest";
import { copyDemoData } from "../db/seed-demo.ts";
import { withDb } from "../src/db.ts";
import { TASKS_EXTENSION } from "../src/tasks.ts";
import { connectTestUser, reconnect, type TestUser } from "./auth-helpers.ts";
import { send } from "./mcp-helpers.ts";

export const TASKS = { extensions: { [TASKS_EXTENSION]: {} } };
// An app that can show the user a form as well.
export const TASKS_AND_FORMS = { ...TASKS, elicitation: {} };
export const H1 = { from_month: "2026-01", to_month: "2026-06" };
export const LONG = { from_month: "2025-07", to_month: "2026-12" };
export type Reply = { result?: Record<string, unknown>; error?: { code: number; message: string; data?: unknown } };

export const ticketFor = (user: TestUser, args: Record<string, unknown> = H1, capabilities: Record<string, unknown> = TASKS) =>
	send(user, "tools/call", { name: "generate_sales_report", arguments: args }, capabilities) as Promise<Reply>;
export const taskIdFor = async (...args: Parameters<typeof ticketFor>) => {
	const reply = await ticketFor(...args);
	expect(reply.result?.taskId, JSON.stringify(reply)).toBeTypeOf("string");
	return reply.result!.taskId as string;
};
export const taskOf = (user: TestUser, taskId: string, capabilities: Record<string, unknown> = TASKS) =>
	send(user, "tasks/get", { taskId }, capabilities) as Promise<Reply>;
export const cancelTask = (user: TestUser, taskId: string) => send(user, "tasks/cancel", { taskId }, TASKS) as Promise<Reply>;
export const answerTask = (user: TestUser, taskId: string, answer: unknown, key = "confirm_size") =>
	send(user, "tasks/update", { taskId, inputResponses: { [key]: answer } }, TASKS) as Promise<Reply>;
export const YES = { action: "accept", content: { make_report: true } };

// Asks until the task is as the test wants it, and checks every answer against the official schema.
export const taskUntil = async (user: TestUser, taskId: string, wanted: (task: Record<string, unknown>) => boolean) => {
	let task: Record<string, unknown> = {};
	for (let i = 0; i < 40; i++) {
		const reply = await taskOf(user, taskId);
		task = reply.result ?? {};
		expect(isDetailedTaskV2(task), JSON.stringify(reply)).toBe(true);
		if (wanted(task)) return task;
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
	throw new Error(`the task is still ${JSON.stringify(task)}`);
};

// The official client library, connected to our server as this user.
export const appOf = (user: TestUser, onInputRequest?: WithTasksOptions["onInputRequest"]) =>
	withTasks(
		{
			endpointId: "step-14",
			taskCapabilities: { generation: "v2", capabilities: {} },
			invalidated: false,
			onServerRequest: () => () => {},
			onNotification: () => () => {},
			onInvalidated: () => () => {},
			dispatch: async (request) => {
				const { method, params } = request as { method: string; params: Record<string, unknown> };
				const { result, error } = (await send(user, method, params, onInputRequest ? TASKS_AND_FORMS : TASKS)) as { result: never; error?: never };
				return error ? { kind: "error", error } : { kind: "result", result };
			},
		},
		{ onInputRequest },
	);

// Asma with demo data, Bilal as a member of her company, and Bano in another company.
export const connectThree = async (file: string) => {
	const bilalsEmail = `bilal.${file}@example.com`;
	const [asma, bano, joined] = await Promise.all([connectTestUser(`asma.${file}@example.com`), connectTestUser(`bano.${file}@example.com`), connectTestUser(bilalsEmail)]);
	await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?1, ?2, ?3, 'member', ?4)")
		.bind(crypto.randomUUID(), asma.orgId, joined.userId, new Date().toISOString()).run();
	const bilal = await reconnect(bilalsEmail, asma.orgId);
	await withDb(env.OWNER_DATABASE_URL, (db) => copyDemoData(db, asma.orgId));
	return { asma, bilal, bano };
};
