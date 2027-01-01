// The Workflow behind start_sales_report: it makes one company's sales report for one year.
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
//   - publishing first looks whether the report is published already, and then does nothing.
//
// Between saving and publishing the run waits for an admin. While it waits, nothing of it is in
// memory and it costs no CPU: Cloudflare keeps its steps' results and wakes it when the approval
// comes, or when the time is up.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import type { Client } from "pg";
import { forTenant, logDbError } from "./db.ts";
import { type Approval, APPROVAL_EVENT, APPROVAL_TIMEOUT, approvalSchema, computeReport, lastOrder, OPEN, type OrdersPage, readOrders, type ReportLine, type SalesReport } from "./reports.ts";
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
			if (!(await this.makeReport(job, step))) return { published: false };
			return { published: await this.publishWhenApproved(job, step) };
		} catch (error) {
			// A step ran out of tries. Write that down, so the user isn't left waiting.
			await step.do("record the failure", STEP, () => endRun(this.env, job, "failed", "The server could not finish it after several tries."));
			throw error; // the run shows as errored in Cloudflare too
		}
	}

	private async makeReport(job: Job, step: WorkflowStep): Promise<boolean> {
		const begin = await step.do("prepare", STEP, () =>
			inRun(this.env, job, "preparing", async (db, tenant, year) => ({
				year,
				last: await lastOrder(db, tenant.orgId, year),
				currency: (await getSettings(this.env.SETTINGS, tenant, (work) => work(db))).currency,
			})),
		);
		if (begin.stop) return false;
		const { year, last, currency } = begin.value;

		const lines: ReportLine[] = [];
		let after: string | null = "0";
		for (let page = 1; after !== null; page++) {
			const from: string = after;
			const read: Outcome<OrdersPage> = await step.do(`read orders, page ${page}`, STEP, () =>
				inRun(this.env, job, `reading orders, page ${page}`, (db, tenant) => readOrders(db, tenant.orgId, year, from, last)),
			);
			if (read.stop) return false;
			lines.push(...read.value.lines);
			after = read.value.next;
		}

		const report = await step.do("compute totals", STEP, async () => computeReport(year, currency, lines));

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
	work: (db: Client, tenant: TenantContext, year: number) => Promise<T>,
): Promise<Outcome<T>> {
	return withoutDetails(job, async () => {
		const { envelope, runId } = job;
		const member = await loadTenant(env, envelope);
		if (!member.ok) {
			await endRun(env, job, "refused", "The user who started this report is no longer a member of the company.");
			return { stop: true };
		}
		return forTenant(tenantDatabase(env, member.tenant), async (db) => {
			const { rows } = await db.query<{ report_year: number }>(
				`UPDATE sales_reports SET current_step = $4, updated_at = now()
				 WHERE org_id = $1 AND run_id = $2 AND created_by = $3 AND status = 'running' RETURNING report_year`,
				[envelope.orgId, runId, envelope.userId, stepName],
			);
			if (!rows[0]) return { stop: true };
			return { stop: false, value: await work(db, member.tenant, rows[0].report_year) };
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
async function endRun(env: Stores, job: Job, status: "refused" | "expired" | "failed", reason: string): Promise<void> {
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
