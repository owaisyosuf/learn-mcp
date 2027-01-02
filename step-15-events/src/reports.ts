// Sales reports for a period of months. This file starts a run, does the sums and shows how a run is going.
// The work itself is a Cloudflare Workflow: src/report-workflow.ts.
import type { Client } from "pg";
import { z } from "zod";
import { type TenantContext, type TenantEnvelope, tenantEnvelope } from "./tenant.ts";
import { type ReportGroup, reportGroup as group, type ReportStatus } from "./widget-data.ts";

// Each page is one step of the Workflow, and the free plan has 3,000 steps a day and 1,024 a run.
export const ORDERS_PER_PAGE = 50;
export const MAX_REPORT_ORDERS = 10_000;
// A longer report is made only after the user confirms its size.
export const MAX_REPORT_MONTHS = 12;

// The first and the last month, as YYYY-MM. Both are included.
export interface Period {
	from: string;
	to: string;
}
export const yearPeriod = (year: number): Period => ({ from: `${year}-01`, to: `${year}-12` });

const monthNumber = (month: string) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5));
export const monthsIn = ({ from, to }: Period) => monthNumber(to) - monthNumber(from) + 1;

// For people to read: a whole calendar year is just "2026".
export function periodName({ from, to }: Period): string {
	if (from.slice(0, 4) === to.slice(0, 4) && from.endsWith("-01") && to.endsWith("-12")) return from.slice(0, 4);
	return from === to ? from : `${from} to ${to}`;
}

// A run that is not over: the Workflow is working, or waits for an admin.
export const OPEN = "('needs_confirmation', 'running', 'waiting_for_approval')";

// ------------------------------------------------------------------- reading the orders

// One product in one order. Money is in cents, a whole number, so adding up can't lose anything.
export interface ReportLine {
	order_id: string;
	month: string; // YYYY-MM
	customer_id: string;
	customer: string;
	product_id: string;
	product: string;
	quantity: number;
	cents: number;
}

export interface OrdersPage {
	lines: ReportLine[];
	// Where the next page starts. Null on the last page.
	next: string | null;
}

// $2 and $3 are the first and the last month.
const IN_PERIOD = "org_id = $1 AND order_date >= ($2::text || '-01')::date AND order_date < ($3::text || '-01')::date + interval '1 month'";

export async function countOrders(db: Client, orgId: string, { from, to }: Period): Promise<number> {
	const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM orders WHERE ${IN_PERIOD}`, [orgId, from, to]);
	return rows[0]!.n;
}

// The newest order when the run begins. Orders added later are left out, so a page that is read
// again after a failure holds the same orders as the first time.
export async function lastOrder(db: Client, orgId: string, { from, to }: Period): Promise<string> {
	const { rows } = await db.query<{ last: string }>(`SELECT coalesce(max(order_id), 0)::text AS last FROM orders WHERE ${IN_PERIOD}`, [orgId, from, to]);
	return rows[0]!.last;
}

export async function readOrders(db: Client, orgId: string, period: Period, after: string, last: string): Promise<OrdersPage> {
	const { rows: orders } = await db.query<{ id: string }>(
		`SELECT order_id::text AS id FROM orders WHERE ${IN_PERIOD} AND order_id > $4 AND order_id <= $5 ORDER BY orders.order_id LIMIT $6`,
		[orgId, period.from, period.to, after, last, ORDERS_PER_PAGE],
	);
	const ids = orders.map((order) => order.id);
	const { rows: lines } = await db.query<ReportLine>(
		`SELECT o.order_id::text, to_char(o.order_date, 'YYYY-MM') AS month, cu.customer_id::text, cu.name AS customer,
		        p.product_id::text, p.name AS product, i.quantity, (i.quantity * i.unit_price * 100)::float8 AS cents
		 FROM orders o
		 JOIN customers cu USING (org_id, customer_id)
		 JOIN order_items i USING (org_id, order_id)
		 JOIN products p USING (org_id, product_id)
		 WHERE o.org_id = $1 AND o.order_id = ANY($2::bigint[])
		 ORDER BY o.order_id, p.product_id`,
		[orgId, ids],
	);
	return { lines, next: ids.length === ORDERS_PER_PAGE ? ids.at(-1)! : null };
}

// ------------------------------------------------------------------- the sums

export const reportSchema = z.object({
	from_month: z.string(),
	to_month: z.string(),
	currency: z.string(),
	total: group.omit({ name: true }),
	by_month: z.array(group),
	by_product: z.array(group),
	by_customer: z.array(group),
});
export type SalesReport = z.infer<typeof reportSchema>;

// Lines -> report. No database, clock or random number, so the same lines always give the same report.
export function computeReport(period: Period, currency: string, lines: ReportLine[]): SalesReport {
	const add = (key: (line: ReportLine) => string, name: (line: ReportLine) => string) => {
		const groups = new Map<string, { name: string; orders: Set<string>; units: number; cents: number }>();
		for (const line of lines) {
			let sum = groups.get(key(line));
			if (!sum) groups.set(key(line), (sum = { name: name(line), orders: new Set(), units: 0, cents: 0 }));
			sum.orders.add(line.order_id);
			sum.units += line.quantity;
			sum.cents += line.cents;
		}
		return [...groups.values()].map(({ name, orders, units, cents }) => ({ name, orders: orders.size, units, revenue: cents / 100 }));
	};
	const bestFirst = (a: ReportGroup, b: ReportGroup) => b.revenue - a.revenue || a.name.localeCompare(b.name);
	const [total] = add(() => "all", () => "all");
	return {
		from_month: period.from,
		to_month: period.to,
		currency,
		total: { orders: total?.orders ?? 0, units: total?.units ?? 0, revenue: total?.revenue ?? 0 },
		by_month: add((l) => l.month, (l) => l.month).sort((a, b) => a.name.localeCompare(b.name)),
		// By ID, because two customers can share a name.
		by_product: add((l) => l.product_id, (l) => l.product).sort(bestFirst),
		by_customer: add((l) => l.customer_id, (l) => l.customer).sort(bestFirst),
	};
}

// ------------------------------------------------------------------- starting a run

// Something the user can act on. Nothing was started.
export class ReportProblem extends Error {}

type Transaction = <T>(work: (db: Client) => Promise<T>) => Promise<T>;
export type ReportRuns = Workflow<TenantEnvelope>;

// What Cloudflare knows about a run. Neon says "running" until the Workflow says otherwise, and a
// Workflow that broke completely can't say anything.
async function runState(runs: ReportRuns, runId: string): Promise<"alive" | "dead" | "missing"> {
	try {
		const { status } = await (await runs.get(runId)).status();
		return status === "errored" || status === "terminated" ? "dead" : "alive";
	} catch (error) {
		if (/not[ _.]?found/i.test(String((error as Error)?.message))) return "missing";
		throw error;
	}
}

const markFailed = (db: Transaction, orgId: string, runId: string, reason: string) =>
	db((client) =>
		client.query(
			`UPDATE sales_reports SET status = 'failed', stopped_reason = $3, updated_at = now() WHERE org_id = $1 AND run_id = $2 AND status IN ${OPEN}`,
			[orgId, runId, reason],
		),
	);

async function launch(db: Transaction, runs: ReportRuns, runId: string, envelope: TenantEnvelope): Promise<void> {
	try {
		await runs.create({ id: runId, params: envelope });
	} catch (error) {
		// Maybe it did start and only the answer was lost, or another call was quicker.
		if ((await runState(runs, runId).catch(() => "missing")) === "alive") return;
		// The Workflow stops at once if its line here isn't "running", so a late start does nothing.
		await markFailed(db, envelope.orgId, runId, "The report could not be started.");
		throw error;
	}
}

// Writes the run down first and starts the Workflow second. The other way round, the Workflow could
// look for a line that isn't there yet.
export async function startReport(
	db: Transaction,
	runs: ReportRuns,
	tenant: TenantContext,
	period: Period,
	canConfirm = false, // can the app show the user a question and send the answer back?
): Promise<{ run_id: string; already_running: boolean; waiting_for_approval: boolean }> {
	const { orgId, userId } = tenant;
	const { from, to } = period;
	const name = periodName(period);
	if (from > to) throw new ReportProblem(`The months are the wrong way round: ${from} is after ${to}. Swap them and try again.`);
	const long = monthsIn(period) > MAX_REPORT_MONTHS;
	if (long && !canConfirm) {
		throw new ReportProblem(`${name} is ${monthsIn(period)} months, and this app can't ask the user to confirm a report of more than ${MAX_REPORT_MONTHS}. Ask the user for a shorter period.`);
	}
	// Twice, because the first round may only clear away a run that died.
	for (let round = 0; round < 2; round++) {
		const line = await db(async (client) => {
			const orders = await countOrders(client, orgId, period);
			if (orders === 0) throw new ReportProblem(`Your company has no orders in ${name}, so there is nothing to report. Ask the user which period they mean.`);
			if (orders > MAX_REPORT_ORDERS) {
				throw new ReportProblem(`${name} has ${orders} orders, and a report holds at most ${MAX_REPORT_ORDERS}. Use a shorter period, or get_sales_summary.`);
			}
			const { rows: added } = await client.query<{ run_id: string; created_by: string }>(
				`INSERT INTO sales_reports (org_id, run_id, created_by, from_month, to_month, status, orders_to_confirm) VALUES ($1, $2, $3, $4, $5, $6, $7)
				 ON CONFLICT (org_id, from_month, to_month) WHERE status IN ${OPEN} DO NOTHING RETURNING run_id, created_by`,
				[orgId, crypto.randomUUID(), userId, from, to, long ? "needs_confirmation" : "running", long ? orders : null],
			);
			if (added[0]) return { ...added[0], waiting: false, added: true };
			const { rows: running } = await client.query<{ run_id: string; created_by: string; waiting: boolean }>(
				`SELECT run_id, created_by, status = 'waiting_for_approval' AS waiting FROM sales_reports WHERE org_id = $1 AND from_month = $2 AND to_month = $3 AND status IN ${OPEN}`,
				[orgId, from, to],
			);
			return running[0] && { ...running[0], added: false };
		});
		if (!line) continue; // it finished between the two questions
		// A run that never reached Cloudflare is started now, still in the name of who asked for it. If
		// Cloudflare can't say, leave it alone: get_report_status will show what became of it.
		const state = line.added ? "missing" : await runState(runs, line.run_id).catch(() => "alive" as const);
		// One that was already waiting for approval can't be started again half-way.
		if (state === "dead" || (state === "missing" && line.waiting)) {
			await markFailed(db, orgId, line.run_id, "The report stopped unexpectedly.");
			continue;
		}
		if (state === "missing") await launch(db, runs, line.run_id, { ...tenantEnvelope(tenant), userId: line.created_by });
		return { run_id: line.run_id, already_running: !line.added, waiting_for_approval: line.waiting };
	}
	throw new Error("the report could not be started");
}

// ------------------------------------------------------------------- confirming and cancelling

export const CONFIRM_EVENT = "report-size-answer";
export const CONFIRM_TIMEOUT = "1 hour";

// What the event carries: who answered, from their verified token, and what they said.
export const answerSchema = z.object({ orgId: z.string(), userId: z.string(), requestId: z.string(), confirmed: z.boolean() });
export type Answer = z.infer<typeof answerSchema>;

// The answer has arrived and the Workflow hasn't read it yet, so the question isn't asked again.
const ANSWERED = "reading the user's answer";

// Wakes the Workflow, which checks again who answered and then makes the report or cancels it. Only
// the user who started the run gets here (src/tasks.ts looks it up first).
export async function answerSize(db: Transaction, runs: ReportRuns, tenant: TenantContext, runId: string, confirmed: boolean): Promise<void> {
	const answer: Answer = { ...tenantEnvelope(tenant), confirmed };
	await (await runs.get(runId)).sendEvent({ type: CONFIRM_EVENT, payload: answer });
	await db((client) =>
		client.query(
			"UPDATE sales_reports SET current_step = $4, updated_at = now() WHERE org_id = $1 AND run_id = $2 AND created_by = $3 AND status = 'needs_confirmation'",
			[tenant.orgId, runId, tenant.userId, ANSWERED],
		),
	);
}

// Stops a run of the caller's that hasn't made its report yet. Anything else stays as it is.
export async function cancelReport(db: Transaction, runs: ReportRuns, tenant: TenantContext, runId: string): Promise<void> {
	// The line first. Every step checks it before it does anything, so from here on nothing is saved,
	// even if Cloudflare doesn't get the message below.
	await db((client) =>
		client.query(
			`UPDATE sales_reports SET status = 'cancelled', stopped_reason = 'The user cancelled it.', updated_at = now()
			 WHERE org_id = $1 AND run_id = $2 AND created_by = $3 AND status IN ('needs_confirmation', 'running')`,
			[tenant.orgId, runId, tenant.userId],
		),
	);
	const { rows } = await db((client) =>
		client.query<{ status: ReportStatus["status"] }>("SELECT status FROM sales_reports WHERE org_id = $1 AND run_id = $2 AND created_by = $3", [tenant.orgId, runId, tenant.userId]),
	);
	// Also when an earlier call cancelled it: maybe that one got no further than the line.
	if (rows[0]?.status !== "cancelled" || (await runState(runs, runId)) !== "alive") return;
	const run = await runs.get(runId);
	// One that has ended by itself can't be terminated, and needn't be.
	if ((await run.status()).status !== "complete") await run.terminate();
}

// ------------------------------------------------------------------- approval

export const APPROVAL_EVENT = "report-approval";
export const APPROVAL_TIMEOUT = "24 hours";

// What the event carries: who approved, from their verified token. Not their role, because that is
// read again right before publishing.
export const approvalSchema = z.object({ orgId: z.string(), userId: z.string(), requestId: z.string() });
export type Approval = z.infer<typeof approvalSchema>;

// Publishing takes a few seconds. An app that asks for the status in between could read "waiting for
// approval" and tell the user that the approval failed, so approve_report waits a moment for the
// result, and until then the status says that the approval has arrived.
const PUBLISHING = "approved, being published";
const PUBLISH_WAIT_MS = 8000;

export interface Approved {
	period: string;
	status: "published" | "being_published";
	already_published: boolean;
}

// Wakes the Workflow, which publishes the report. Undefined if this company has no such run.
// Safe to call twice: the Workflow waits for one event, and a second one changes nothing.
export async function approveReport(db: Transaction, runs: ReportRuns, tenant: TenantContext, runId: string): Promise<Approved | undefined> {
	// Looked up in the caller's own company first, so nobody can send an event to another company's run.
	const { rows } = await db((client) =>
		client.query<{ from: string; to: string; status: ReportStatus["status"] }>('SELECT from_month AS "from", to_month AS "to", status FROM sales_reports WHERE org_id = $1 AND run_id = $2', [tenant.orgId, runId]),
	);
	const run = rows[0];
	if (!run) return undefined;
	const period = periodName(run);
	if (run.status === "published") return { period, status: "published", already_published: true };
	if (run.status === "running" || run.status === "needs_confirmation") throw new ReportProblem("This report is still being made, so there is nothing to approve yet. Use get_report_status to see when it is ready. Nothing was approved.");
	if (run.status !== "waiting_for_approval") {
		throw new ReportProblem(`This report can't be approved any more, because its run is ${run.status}. Use get_report_status to see why, and start_sales_report to make a new one. Nothing was approved.`);
	}
	const approval: Approval = tenantEnvelope(tenant);
	await (await runs.get(runId)).sendEvent({ type: APPROVAL_EVENT, payload: approval });
	let { rows: now } = await db((client) =>
		client.query<{ status: ReportStatus["status"]; stopped_reason: string | null }>(
			"UPDATE sales_reports SET current_step = $3 WHERE org_id = $1 AND run_id = $2 AND status = 'waiting_for_approval' RETURNING status, stopped_reason",
			[tenant.orgId, runId, PUBLISHING],
		),
	);
	// No row means that it was published before the line above could be written.
	const until = Date.now() + PUBLISH_WAIT_MS;
	while (!now[0] || (now[0].status === "waiting_for_approval" && Date.now() < until)) {
		if (now[0]) await new Promise((resolve) => setTimeout(resolve, 1000));
		({ rows: now } = await db((client) =>
			client.query<{ status: ReportStatus["status"]; stopped_reason: string | null }>("SELECT status, stopped_reason FROM sales_reports WHERE org_id = $1 AND run_id = $2", [tenant.orgId, runId]),
		));
	}
	const { status, stopped_reason } = now[0]!;
	if (stopped_reason) throw new ReportProblem(`The report was not published (${status}). Why: ${stopped_reason}`);
	return { period, status: status === "published" ? "published" : "being_published", already_published: false };
}

// ------------------------------------------------------------------- status

const TOP = 5;

function summarize(report: SalesReport): ReportStatus["summary"] {
	return {
		currency: report.currency,
		total: report.total,
		best_month: report.by_month.reduce<ReportGroup | null>((best, month) => (best && best.revenue >= month.revenue ? best : month), null),
		top_products: report.by_product.slice(0, TOP),
		top_customers: report.by_customer.slice(0, TOP),
	};
}

// The company's run with this ID, or its latest. Undefined if there is none, and the same undefined
// if it is another company's. Everybody in a company may see its reports, as they see its orders.
export async function reportStatus(db: Transaction, runs: ReportRuns, tenant: TenantContext, runId: string | null): Promise<ReportStatus | undefined> {
	const { rows } = await db((client) =>
		client.query<{
			run_id: string; created_by: string; from: string; to: string; status: ReportStatus["status"]; current_step: string;
			created_at: Date; updated_at: Date;
			stopped_reason: string | null; report: unknown; settled_in: boolean; orders_to_confirm: number | null;
		}>(
			`SELECT run_id, created_by, from_month AS "from", to_month AS "to", status, current_step, stopped_reason, report, created_at, updated_at, orders_to_confirm,
			        created_at < now() - interval '1 minute' AS settled_in
			 FROM sales_reports WHERE org_id = $1 AND ($2::text IS NULL OR run_id = $2)
			 ORDER BY created_at DESC, run_id LIMIT 1`,
			[tenant.orgId, runId],
		),
	);
	const run = rows[0];
	if (!run) return undefined;
	let { status, stopped_reason } = run;
	const open = () => status === "needs_confirmation" || status === "running" || status === "waiting_for_approval";
	if (open()) {
		// Is anybody still working on it? If Cloudflare can't say, believe the line in Neon.
		const state = await runState(runs, run.run_id).catch(() => "alive");
		if (state === "dead" || (state === "missing" && run.settled_in)) {
			status = "failed";
			stopped_reason = "The report stopped unexpectedly.";
		}
	}
	const mayRead = status === "published" || (status === "waiting_for_approval" && tenant.role === "admin");
	return {
		run_id: run.run_id,
		period: periodName(run),
		status,
		finished: !open(),
		current_step: run.current_step,
		stopped_reason,
		started_by_you: run.created_by === tenant.userId,
		started_at: run.created_at.toISOString(),
		updated_at: run.updated_at.toISOString(),
		to_confirm: status === "needs_confirmation" && run.current_step !== ANSWERED ? { months: monthsIn(run), orders: run.orders_to_confirm! } : null,
		summary: mayRead ? summarize(reportSchema.parse(run.report)) : null,
	};
}

export function reportStatusAsText(s: ReportStatus): string {
	const line = (g: ReportGroup) => `${g.name}: ${g.revenue} (${g.orders} orders)`;
	const name = `The ${s.period} sales report (run ${s.run_id})`;
	if (s.to_confirm) return `${name} would cover ${s.to_confirm.months} months and ${s.to_confirm.orders} orders. It waits until the user who asked for it confirms that in their app. Without an answer it is cancelled ${CONFIRM_TIMEOUT} after it was asked.`;
	if (s.status === "running" || s.status === "needs_confirmation") return `${name} is still being made. Step now: ${s.current_step}. Check again in a minute, not sooner.`;
	if (s.stopped_reason) return `${name} was not published (${s.status}). Why: ${s.stopped_reason} A new one can be started.`;
	if (s.status === "waiting_for_approval" && s.current_step === PUBLISHING) return `${name} is approved and is being published now. The approval was accepted, so don't approve it again. Check again in a few seconds.`;
	if (!s.summary) return `${name} is ready and waits for approval by an admin of the company. Until then only admins can see it. Without approval it expires ${APPROVAL_TIMEOUT} after it was ready.`;
	const { currency, total, best_month, top_products, top_customers } = s.summary;
	return [
		s.status === "published"
			? `${name} is published.`
			: `${name} is ready but NOT published. Show this to the user. If they approve it, use approve_report with this run ID. Without approval it expires ${APPROVAL_TIMEOUT} after it was ready.`,
		`All amounts are in ${currency}.`,
		`Total: ${total.revenue} from ${total.orders} orders and ${total.units} units.`,
		...(best_month ? [`Best month: ${line(best_month)}`] : []),
		"Top products:",
		...top_products.map((g) => `- ${line(g)}`),
		"Top customers:",
		...top_customers.map((g) => `- ${line(g)}`),
	].join("\n");
}
