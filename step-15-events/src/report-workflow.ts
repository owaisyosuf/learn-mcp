// The Workflow behind generate_sales_report and start_sales_report: it makes one company's sales
// report for a period of months.
//
// Cloudflare saves what each step returns. If the Worker crashes or is deployed again, run() starts
// from the top, but a step that already finished is not done again: its saved result is used. So
// everything that reads, writes or can change belongs INSIDE a step, and the code between the steps
// only passes results on.
//
// A step that fails is tried again, and it can fail after its work was done. So every step must be
// safe to do twice:
//   - reading orders and adding up change nothing;
//   - saving writes the same report into the same line, and only while that line says "running";
//   - the user's answer is written down only while the line says "needs_confirmation";
//   - publishing first looks whether the report is published already, and then does nothing.
//
// A run can wait twice: before it starts, for the user's yes to a report of more than a year, and
// between saving and publishing, for an admin. While it waits, nothing of it is in
// memory and it costs no CPU: Cloudflare keeps its steps' results and wakes it when the approval
// comes, or when the time is up.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import type { Client } from "pg";
import { forTenant, logDbError } from "./db.ts";
import { type Answer, answerSchema, type Approval, APPROVAL_EVENT, APPROVAL_TIMEOUT, approvalSchema, computeReport, CONFIRM_EVENT, CONFIRM_TIMEOUT, countOrders, lastOrder, OPEN, ORDERS_PER_PAGE, type OrdersPage, type Period, readOrders, type ReportLine, type SalesReport } from "./reports.ts";
import { type DatabaseEnv, inCompany, tenantDatabase } from "./router.ts";
import { getSettings } from "./settings.ts";
import { loadTenant, type TenantContext, type TenantEnvelope, type TenantStores } from "./tenant.ts";

type Stores = TenantStores & DatabaseEnv & Pick<Env, "SETTINGS">;

// Five tries: the first, then after 10, 20, 40 and 80 seconds.
const STEP: WorkflowStepConfig = {
	retries: { limit: 4, delay: "10 seconds", backoff: "exponential" },
	timeout: "1 minute",
	// Results hold customers' names and sales. This hides them in the events Cloudflare sends out.
	sensitive: "output",
};

// The envelope travels with the run. The run's ID is the line's ID in sales_reports.
interface Job {
	envelope: TenantEnvelope;
	runId: string;
}

// What a step gives back: its result, or "stop", when the run may not go on.
type Outcome<T> = { stop: false; value: T } | { stop: true };

export class GenerateSalesReport extends WorkflowEntrypoint<Env, TenantEnvelope> {
	async run(event: WorkflowEvent<TenantEnvelope>, step: WorkflowStep): Promise<{ published: boolean }> {
		const job: Job = { envelope: event.payload, runId: event.instanceId };
		try {
			if (!(await this.confirmed(job, step))) return { published: false };
			if (!(await this.makeReport(job, step))) return { published: false };
			return { published: await this.publishWhenApproved(job, step) };
		} catch (error) {
			// A step ran out of tries. Write that down, so the user isn't left waiting.
			await step.do("record the failure", STEP, () => endRun(this.env, job, "failed", "The server could not finish it after several tries."));
			throw error; // the run shows as errored in Cloudflare too
		}
	}

	private async confirmed(job: Job, step: WorkflowStep): Promise<boolean> {
		if (!(await step.do("is there a question?", STEP, () => needsConfirmation(this.env, job)))) return true;
		let answer: unknown = null;
		try {
			// tasks/update sends this event (src/tasks.ts).
			answer = (await step.waitForEvent<Answer>("wait for the user's answer", { type: CONFIRM_EVENT, timeout: CONFIRM_TIMEOUT })).payload;
		} catch {
			// The only error waitForEvent throws: no answer in time. It stays null.
		}
		return step.do("read the answer", STEP, () => readAnswer(this.env, job, answer));
	}

	private async makeReport(job: Job, step: WorkflowStep): Promise<boolean> {
		const begin = await step.do("prepare", STEP, () =>
			inRun(this.env, job, "preparing", async (db, tenant, period) => ({
				period,
				last: await lastOrder(db, tenant.orgId, period),
				pages: Math.ceil((await countOrders(db, tenant.orgId, period)) / ORDERS_PER_PAGE),
				currency: (await getSettings(this.env.SETTINGS, tenant, (work) => work(db))).currency,
			})),
		);
		if (begin.stop) return false;
		const { period, last, pages, currency } = begin.value;

		const lines: ReportLine[] = [];
		let after: string | null = "0";
		for (let page = 1; after !== null; page++) {
			const from: string = after;
			const read: Outcome<OrdersPage> = await step.do(`read orders, page ${page}`, STEP, () =>
				inRun(this.env, job, `reading orders, page ${page} of ${pages}`, (db, tenant) => readOrders(db, tenant.orgId, period, from, last)),
			);
			if (read.stop) return false;
			lines.push(...read.value.lines);
			after = read.value.next;
		}

		const report = await step.do("compute totals", STEP, async () => computeReport(period, currency, lines));

		return step.do("save the report", STEP, () => saveReport(this.env, job, report));
	}

	private async publishWhenApproved(job: Job, step: WorkflowStep): Promise<boolean> {
		let approval: unknown;
		try {
			// approve_report sends this event (src/reports.ts).
			approval = (await step.waitForEvent<Approval>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT })).payload;
		} catch {
			// The only error waitForEvent throws: nobody approved it in time.
			await step.do("record that it expired", STEP, () => endRun(this.env, job, "expired", `No admin approved it within ${APPROVAL_TIMEOUT}.`));
			return false;
		}
		return step.do("publish the report", STEP, () => publishReport(this.env, job, approval));
	}
}

async function needsConfirmation(env: Stores, { envelope, runId }: Job): Promise<boolean> {
	return withoutDetails({ envelope, runId }, () =>
		inCompany(env, envelope.orgId, async (db) => {
			const { rowCount } = await db.query("SELECT 1 FROM sales_reports WHERE org_id = $1 AND run_id = $2 AND created_by = $3 AND status = 'needs_confirmation'", [envelope.orgId, runId, envelope.userId]);
			return rowCount === 1;
		}),
	);
}

// True if the report may be made. Who answered comes from the event, and whether they are still in the
// company is read now: the answer can be an hour younger than the question.
// Exported for its test only.
export async function readAnswer(env: Stores, job: Job, event: unknown): Promise<boolean> {
	const { envelope, runId } = job;
	const cancel = async (reason: string) => {
		await endRun(env, job, "cancelled", reason);
		return false;
	};
	return withoutDetails(job, async () => {
		// First, also when nobody answered: a user who was removed can't answer any more.
		const starter = await loadTenant(env, envelope);
		if (!starter.ok) return cancel("The user who asked for this report is no longer a member of the company.");
		if (event === null) return cancel(`The user did not confirm the size within ${CONFIRM_TIMEOUT}.`);
		const answer = answerSchema.safeParse(event);
		if (!answer.success || answer.data.orgId !== envelope.orgId || answer.data.userId !== envelope.userId) {
			return cancel("The answer did not come from the user who asked for this report.");
		}
		if (!answer.data.confirmed) return cancel("The user decided not to make a report of this size.");
		const { rowCount } = await forTenant(tenantDatabase(env, starter.tenant), (db) =>
			db.query(
				// "running" too: an earlier try did this, and only its answer was lost.
				`UPDATE sales_reports SET status = 'running', current_step = 'confirmed by the user', updated_at = now()
				 WHERE org_id = $1 AND run_id = $2 AND created_by = $3 AND status IN ('needs_confirmation', 'running')`,
				[envelope.orgId, runId, envelope.userId],
			),
		);
		return rowCount === 1;
	});
}

// The approval may be a day younger than the run, and this step may be tried again much later. So
// who approved is taken from the event, and what they may do is read now, from the database.
// Exported for its test only.
export async function publishReport(env: Stores, job: Job, event: unknown): Promise<boolean> {
	const { envelope, runId } = job;
	const key = [envelope.orgId, runId, envelope.userId];
	return withoutDetails(job, async () => {
		const { rows } = await inCompany(env, envelope.orgId, (db) =>
			db.query<{ status: string }>("SELECT status FROM sales_reports WHERE org_id = $1 AND run_id = $2 AND created_by = $3", key),
		);
		if (rows[0]?.status === "published") return true; // done by an earlier try whose answer was lost
		if (rows[0]?.status !== "waiting_for_approval") return false;

		const refuse = async (reason: string) => {
			await endRun(env, job, "refused", reason);
			return false;
		};
		const approval = approvalSchema.safeParse(event);
		if (!approval.success || approval.data.orgId !== envelope.orgId) return refuse("The approval did not come from this company.");
		const [starter, approver] = await Promise.all([loadTenant(env, envelope), loadTenant(env, approval.data)]);
		if (!starter.ok) return refuse("The user who started this report is no longer a member of the company.");
		if (!approver.ok) return refuse("The user who approved this report is no longer a member of the company.");
		if (approver.tenant.role !== "admin") return refuse("The user who approved this report is no longer an admin of the company.");

		const { rowCount } = await forTenant(tenantDatabase(env, approver.tenant), (db) =>
			db.query(
				`UPDATE sales_reports SET status = 'published', approved_by = $4, published_at = now(), updated_at = now(), current_step = 'published'
				 WHERE org_id = $1 AND run_id = $2 AND created_by = $3 AND status = 'waiting_for_approval'`,
				[...key, approver.tenant.userId],
			),
		);
		return rowCount === 1;
	});
}

// Everything a step does with the database goes through here, and it checks three things first, each
// time, because a run can go on long after the user asked for it:
//   1. the user is still a member of the company (read from D1, not from the envelope);
//   2. the run belongs to that company and that user;
//   3. the run is still "running".
async function inRun<T>(
	env: Stores,
	job: Job,
	stepName: string,
	work: (db: Client, tenant: TenantContext, period: Period) => Promise<T>,
): Promise<Outcome<T>> {
	return withoutDetails(job, async () => {
		const { envelope, runId } = job;
		const member = await loadTenant(env, envelope);
		if (!member.ok) {
			await endRun(env, job, "refused", "The user who started this report is no longer a member of the company.");
			return { stop: true };
		}
		return forTenant(tenantDatabase(env, member.tenant), async (db) => {
			const { rows } = await db.query<Period>(
				`UPDATE sales_reports SET current_step = $4, updated_at = now()
				 WHERE org_id = $1 AND run_id = $2 AND created_by = $3 AND status = 'running' RETURNING from_month AS "from", to_month AS "to"`,
				[envelope.orgId, runId, envelope.userId, stepName],
			);
			if (!rows[0]) return { stop: true };
			return { stop: false, value: await work(db, member.tenant, rows[0]) };
		});
	});
}

// Exported for its test only.
export async function saveReport(env: Stores, job: Job, report: SalesReport): Promise<boolean> {
	const { envelope, runId } = job;
	const key = [envelope.orgId, runId, envelope.userId];
	const saved = await inRun(env, job, "saving the report", (db) =>
		db.query("UPDATE sales_reports SET status = 'waiting_for_approval', report = $4, current_step = 'waiting for an admin to approve it' WHERE org_id = $1 AND run_id = $2 AND created_by = $3", [...key, JSON.stringify(report)]).then(() => true),
	);
	if (!saved.stop) return true;
	// Not "running" any more. Maybe this step did save it, and only its answer was lost.
	return withoutDetails(job, () =>
		inCompany(env, envelope.orgId, async (db) => {
			const { rowCount } = await db.query("SELECT 1 FROM sales_reports WHERE org_id = $1 AND run_id = $2 AND created_by = $3 AND status IN ('waiting_for_approval', 'published')", key);
			return rowCount === 1;
		}),
	);
}

// Writes down why a run ended without a published report. It needs no member, because it gives nothing away.
async function endRun(env: Stores, job: Job, status: "refused" | "expired" | "failed" | "cancelled", reason: string): Promise<void> {
	const { envelope, runId } = job;
	await withoutDetails(job, () =>
		inCompany(env, envelope.orgId, (db) =>
			db.query(
				`UPDATE sales_reports SET status = $4, stopped_reason = $5, updated_at = now()
				 WHERE org_id = $1 AND run_id = $2 AND created_by = $3 AND status IN ${OPEN}`,
				[envelope.orgId, runId, envelope.userId, status, reason],
			),
		),
	);
}

// Cloudflare keeps the message of an error a step throws, and a database error can quote a row. So
// the real one goes to our log, without its details, and the step throws a plain one.
async function withoutDetails<T>({ envelope }: Job, work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (error) {
		logDbError("a report step failed", envelope, error);
		throw new Error("The database did not answer.");
	}
}
