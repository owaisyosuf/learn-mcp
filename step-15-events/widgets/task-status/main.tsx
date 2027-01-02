// The screen for a sales report (TaskStatus): how the run is going, and then the finished report.
// An app that supports tasks opens it with the finished report. In another app it opens while the
// run still works, so it asks get_report_status again until there is something final to show.
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useRef, useState } from "react";
import { type ReportStatus, reportStatusSchema } from "../../src/widget-data.ts";
import { money, mount, useToolResult } from "../shared/host.tsx";
import "./task-status.css";

const EVERY_MS = 5000;
const MAX_CHECKS = 60; // five minutes; then a button, so a forgotten screen doesn't ask for ever

const working = (report: ReportStatus) => report.status === "running" || report.status === "needs_confirmation";

// Our own read-only tool, called through the AI app. The widget holds no token and names no company.
async function check(app: App, runId: string): Promise<ReportStatus> {
	const reply = await app.callServerTool({ name: "get_report_status", arguments: { run_id: runId } });
	if (reply.isError) throw new Error("get_report_status answered with an error");
	return reportStatusSchema.parse(reply.structuredContent);
}

function headline(report: ReportStatus): string {
	if (report.to_confirm) return report.started_by_you ? "Waiting for your answer" : "Waiting for an answer";
	if (working(report)) return "Being made";
	if (report.status === "waiting_for_approval") return "Ready, not published yet";
	if (report.status === "published") return "Published";
	return report.status === "cancelled" ? "Cancelled" : "Stopped";
}

function TaskStatus() {
	const [newer, setNewer] = useState<ReportStatus>();
	const [checks, setChecks] = useState(0);
	const [problem, setProblem] = useState(false);
	// Counts results from the chat, so a slow answer about an older run can't replace a newer one.
	const opened = useRef(0);

	const host = useToolResult("Stockroom report status", reportStatusSchema, () => {
		opened.current += 1;
		setNewer(undefined);
		setChecks(0);
		setProblem(false);
	});
	const app = host.status === "ready" ? host.app : undefined;
	const report = newer ?? (host.status === "ready" ? host.data : undefined);
	const runId = report?.run_id;
	const asking = report !== undefined && working(report) && !problem && checks < MAX_CHECKS;

	useEffect(() => {
		if (!app || !runId || !asking) return;
		const timer = setTimeout(async () => {
			const from = opened.current;
			try {
				const latest = await check(app, runId);
				if (from === opened.current) setNewer(latest);
			} catch {
				if (from === opened.current) setProblem(true);
			} finally {
				// Starts the next round, also when nothing else changed.
				if (from === opened.current) setChecks((n) => n + 1);
			}
		}, EVERY_MS);
		return () => clearTimeout(timer);
	}, [app, runId, asking, checks]);

	if (host.status === "waiting") return <main><p role="status" className="muted">Waiting for the report…</p></main>;
	if (host.status === "failed") return <main><p role="alert" className="problem">{host.message}</p></main>;
	if (!report) return null;

	const { summary } = report;
	return (
		<main>
			<div className="bar">
				<h1>Sales report {report.period}</h1>
				<p role="status" className={`badge ${report.status}`}>{headline(report)}</p>
			</div>

			{working(report) && (
				<div className="progress">
					{report.to_confirm ? (
						<p>{report.to_confirm.months} months and {report.to_confirm.orders} orders. Nothing is made before the user who asked for it says yes.</p>
					) : (
						<>
							{asking && <progress aria-label="The report is being made" />}
							<p>Step now: {report.current_step}</p>
						</>
					)}
				</div>
			)}
			{working(report) && !asking && (
				<div className="bar">
					{problem && <p role="alert" className="problem">The last check didn't work. The report itself goes on.</p>}
					<button type="button" onClick={() => { setProblem(false); setChecks(0); }}>Check again</button>
				</div>
			)}
			{report.stopped_reason && <p className="problem">{report.stopped_reason}</p>}

			{report.status === "waiting_for_approval" && (
				<p className="note">{summary ? "Only admins see these numbers. To publish the report, say in the chat that you approve it." : "An admin of your company must approve it. Until then only admins see the numbers."}</p>
			)}
			{summary && (
				<>
					<dl>
						<div><dt>Revenue</dt><dd>{money(summary.total.revenue, summary.currency)}</dd></div>
						<div><dt>Orders</dt><dd>{summary.total.orders}</dd></div>
						<div><dt>Units</dt><dd>{summary.total.units}</dd></div>
						{summary.best_month && <div><dt>Best month</dt><dd>{summary.best_month.name}</dd></div>}
					</dl>
					<div className="tops">
						{([["Top products", summary.top_products], ["Top customers", summary.top_customers]] as const).map(([title, rows]) => (
							<table key={title}>
								<thead><tr><th scope="col">{title}</th><th scope="col" className="number">Revenue</th></tr></thead>
								<tbody>
									{/* By place, because two customers can share a name. */}
									{rows.map((row, place) => (
										<tr key={place}><th scope="row">{row.name}</th><td className="number">{money(row.revenue, summary.currency)}</td></tr>
									))}
								</tbody>
							</table>
						))}
					</div>
				</>
			)}
		</main>
	);
}

mount(<TaskStatus />);
