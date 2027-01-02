// The admin's approval: who may give it, what happens without it, and publishing twice.
// test/report-authority.test.ts has what happens when somebody loses the right in between.
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../db/seed-demo.ts";
import { withDb } from "../src/db.ts";
import { publishReport } from "../src/report-workflow.ts";
import { connectTestUser, reconnect, type TestUser } from "./auth-helpers.ts";
import { call, removeCompanies, textOf } from "./mcp-helpers.ts";
import { approve, closeRuns, envelope, lineOf, reaches, ready, removeMember, startFor, statusOf, writeDown } from "./report-helpers.ts";

describe.skipIf(env.OWNER_DATABASE_URL === "")("approving a report", () => {
	let asma: TestUser; // an admin
	let bilal: TestUser; // a member of Asma's company
	let gul: TestUser; // an admin of another company
	beforeAll(async () => {
		const joined = await connectTestUser("bilal.approval@example.com");
		[asma, gul] = await Promise.all([connectTestUser("asma.approval@example.com"), connectTestUser("gul.approval@example.com")]);
		await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?1, ?2, ?3, 'member', ?4)")
			.bind(crypto.randomUUID(), asma.orgId, joined.userId, new Date().toISOString()).run();
		bilal = await reconnect("bilal.approval@example.com", asma.orgId);
		await withDb(env.OWNER_DATABASE_URL, (db) => copyDemoData(db, asma.orgId));
	});
	afterEach(() => closeRuns(asma));
	afterAll(async () => {
		if (asma && gul) await removeCompanies([asma.orgId, gul.orgId]);
	});

	it("a member starts a report, only an admin sees it and approves it, and then everybody sees it", async () => {
		const { run_id } = await startFor(bilal);
		expect(await reaches(bilal, run_id, "waiting_for_approval")).toMatchObject({ summary: null, started_by_you: true });
		expect(textOf(await call(bilal, "get_report_status"))).not.toContain("790555");
		expect(await statusOf(asma, run_id)).toMatchObject({ summary: { total: { revenue: 790555 } }, started_by_you: false });
		expect(await startFor(asma)).toMatchObject({ run_id, already_running: true, waiting_for_approval: true });

		const [byMember, byStranger] = [await approve(bilal, run_id), await approve(gul, run_id)];
		expect(textOf(byMember)).toContain("only company admins can approve reports");
		expect(textOf(byStranger)).toBe(textOf(await approve(gul, "no-such-run")));
		expect([byMember.result?.isError, byStranger.result?.isError]).toEqual([true, true]);
		expect((await lineOf(run_id)).status).toBe("waiting_for_approval");

		expect((await approve(asma, run_id)).result?.structuredContent).toMatchObject({ status: "published", already_published: false });
		expect(await reaches(bilal, run_id, "published")).toMatchObject({ finished: true, summary: { total: { revenue: 790555 } } });
		expect(await lineOf(run_id)).toMatchObject({ approved_by: asma.userId, created_by: bilal.userId });
		expect((await approve(asma, run_id)).result?.structuredContent).toMatchObject({ already_published: true });
	});

	it("publishing takes longer than the tool waits: both tools say that the approval was accepted", async () => {
		const { runId, run, begin } = await ready(asma);
		await using _run = run;
		// Fails twice, and is tried again after 10 and then 20 seconds.
		await run.modify((m) => m.mockStepError({ name: "publish the report" }, new Error("down"), 2));
		await begin();
		const reply = await approve(asma, runId);
		expect(reply.result?.structuredContent).toMatchObject({ status: "being_published", already_published: false });
		expect(textOf(reply)).toContain("accepted");
		const status = await call(asma, "get_report_status", { run_id: runId });
		expect(textOf(status)).toContain("The approval was accepted");
		await run.waitForStatus("complete");
		expect(await statusOf(asma, runId)).toMatchObject({ status: "published" });
	});

	it("nobody approves in time: the run expires, and the year is free for a new one", async () => {
		const { runId, run, begin } = await ready(asma);
		await using _run = run;
		await run.modify((m) => m.forceEventTimeout({ name: "wait for approval" }));
		await begin();
		await run.waitForStatus("complete");
		expect(await statusOf(asma, runId)).toMatchObject({ status: "expired", finished: true, summary: null, stopped_reason: "No admin approved it within 24 hours." });
		expect(textOf(await approve(asma, runId))).toContain("its run is expired");
		const next = await writeDown(asma);
		// That one is still being made.
		expect(textOf(await approve(asma, next))).toContain("still being made");
	});

	it("publishing twice, as after a lost answer: still published, even if the approver has left since", async () => {
		const { runId, run } = await ready(asma);
		await using _run = run;
		const job = { envelope: envelope(asma), runId };
		expect(await publishReport(env, job, envelope(asma))).toBe(true);
		const before = await lineOf(runId);
		const putBack = await removeMember(asma);
		const again = await publishReport(env, job, envelope(asma));
		await putBack();
		expect(again).toBe(true);
		expect(await lineOf(runId)).toEqual(before);
	});
});
