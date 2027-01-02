// MCP Tasks (the io.modelcontextprotocol/tasks extension), the server's side. A long job answers with
// a "ticket", the task ID, and the AI app asks tasks/get how the job is going.
//
// The SDK has no server side for Tasks yet, so the few rules we need are written here:
// https://tasks.extensions.modelcontextprotocol.io/specification/2026-07-28/tasks.html
//
// Nothing about a task is kept here. A task IS a report run: its ID is the run's ID, and every answer
// is worked out from the run's line in Neon, so any copy of the Worker can answer.
import { CLIENT_CAPABILITIES_META_KEY, type McpServer, MissingRequiredClientCapabilityError, ProtocolError, ProtocolErrorCode, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { reportStatusAsText } from "./reports.ts";
import type { ReportStatus } from "./widget-data.ts";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

// How often an app should ask. A report usually takes under a minute.
const POLL_MS = 5000;

// What an app can do is said again on EVERY request, because there is no session to remember it.
const declaresTasks = z.object({
	[CLIENT_CAPABILITIES_META_KEY]: z.object({ extensions: z.object({ [TASKS_EXTENSION]: z.looseObject({}) }) }),
});
export const supportsTasks = (ctx: ServerContext): boolean => declaresTasks.safeParse(ctx.mcpReq.envelope).success;

// Can the app show the user a form? It says so as elicitation: {} or elicitation: { form: {} }.
const declaresForms = z.object({
	[CLIENT_CAPABILITIES_META_KEY]: z.object({
		elicitation: z.looseObject({}).refine((elicitation) => "form" in elicitation || Object.keys(elicitation).length === 0),
	}),
});
export const canConfirmInTask = (ctx: ServerContext): boolean => supportsTasks(ctx) && declaresForms.safeParse(ctx.mcpReq.envelope).success;

// A run as a tool's ordinary answer: what get_report_status says, and the result of a finished task.
export const reportResult = (run: ReportStatus) => ({
	content: [{ type: "text" as const, text: reportStatusAsText(run) }],
	structuredContent: { ...run },
	// The run ended without a report. That is the tool's own failure, so the task is "completed" with an
	// error in it. The status "failed" is only for errors of the protocol.
	...(run.stopped_reason !== null && { isError: true }),
});

// The task's work is MAKING the report. An admin's approval comes later, with approve_report, so a
// report that waits for approval is a finished task.
function taskStatus(run: ReportStatus) {
	if (run.to_confirm) return "input_required" as const;
	if (run.status === "running" || run.status === "needs_confirmation") return "working" as const;
	return run.status === "cancelled" ? ("cancelled" as const) : ("completed" as const);
}

const taskFields = (run: ReportStatus) => ({
	taskId: run.run_id,
	status: taskStatus(run),
	// The progress, or why it was cancelled. Made for people to read.
	statusMessage: run.stopped_reason ?? (run.to_confirm ? "waiting for the user to confirm the size" : run.current_step),
	createdAt: run.started_at,
	lastUpdatedAt: run.updated_at,
	ttlMs: null, // never thrown away: the run stays in Neon
	pollIntervalMs: POLL_MS,
});

// The ticket, in place of the tool's answer. Only for an app that supportsTasks: another one would
// not understand it. The ordinary answer goes along, for the tool's output schema.
export const taskTicket = (run: ReportStatus) => ({ resultType: "task", ...taskFields(run), ...reportResult(run) });

// The question before a report of more than a year. A task asks it once, so one name is enough.
const QUESTION = "confirm_size";
const question = (run: ReportStatus, { months, orders }: NonNullable<ReportStatus["to_confirm"]>) => ({
	[QUESTION]: {
		method: "elicitation/create",
		params: {
			mode: "form",
			message: `The report for ${run.period} covers ${months} months and ${orders} orders. That is more than a year. Do you want to make it?`,
			requestedSchema: {
				type: "object",
				properties: { make_report: { type: "boolean", title: "Make this report", default: true } },
				required: ["make_report"],
			},
		},
	},
});
const answerShape = z.object({ action: z.enum(["accept", "decline", "cancel"]), content: z.record(z.string(), z.unknown()).optional() });

export interface TaskActions {
	// Looks up a run for the signed-in user. Undefined means "not theirs" as well as "no such run".
	find(runId: string): Promise<ReportStatus | undefined>;
	answer(runId: string, confirmed: boolean): Promise<void>;
	cancel(runId: string): Promise<void>;
}

export function registerTasks(server: McpServer, actions: TaskActions): void {
	server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

	const taskId = z.string().min(1).max(100);
	const orUnavailable = async <T>(work: Promise<T>): Promise<T> => {
		try {
			return await work;
		} catch {
			throw new ProtocolError(ProtocolErrorCode.InternalError, "The task could not be reached right now. Try again in a moment.");
		}
	};
	// Every request about a task starts here, so none can skip the check of whose task it is.
	const ownRun = async (id: string, ctx: ServerContext): Promise<ReportStatus> => {
		if (!supportsTasks(ctx)) {
			throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });
		}
		const run = await orUnavailable(actions.find(id));
		// The ticket belongs to the user who started the run. The same words for a run that belongs to
		// somebody else, so a guessed ID tells nothing.
		if (!run?.started_by_you) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found.");
		return run;
	};

	server.server.setRequestHandler("tasks/get", { params: z.object({ taskId }) }, async (params, ctx) => {
		const run = await ownRun(params.taskId, ctx);
		const task = taskFields(run);
		if (run.to_confirm) return { ...task, inputRequests: question(run, run.to_confirm) };
		if (task.status === "completed") return { ...task, result: { resultType: "complete", ...reportResult(run) } };
		return task;
	});

	// The user's answer. It is only passed on here: the Workflow decides, after it has checked again who
	// answered. The reply says "received", and tasks/get shows what came of it.
	server.server.setRequestHandler("tasks/update", { params: z.object({ taskId }) }, async (params, ctx) => {
		const run = await ownRun(params.taskId, ctx);
		// The SDK takes the answers out of the params.
		const given = ctx.mcpReq.inputResponses?.[QUESTION];
		// An answer to something we didn't ask, or that was answered already, changes nothing.
		if (given === undefined || !run.to_confirm) return {};
		const answer = answerShape.safeParse(given);
		if (!answer.success) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "The answer must have an action: accept, decline or cancel.");
		// Only a clear yes counts.
		await orUnavailable(actions.answer(run.run_id, answer.data.action === "accept" && answer.data.content?.make_report === true));
		return {};
	});

	// A report that is made already stays: cancelling is a request, and the reply only says "received".
	server.server.setRequestHandler("tasks/cancel", { params: z.object({ taskId }) }, async (params, ctx) => {
		const run = await ownRun(params.taskId, ctx);
		await orUnavailable(actions.cancel(run.run_id));
		return {};
	});
}
