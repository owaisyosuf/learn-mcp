// Who still has the right when a report is published: a user can lose it after the approval, and an
// approval can name another company. Nothing may be published in either case.
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { APPROVAL_EVENT } from "../src/reports.ts";
import { connectTestUser, reconnect, type TestUser } from "./auth-helpers.ts";
import { setRole } from "./import-helpers.ts";
import { removeCompanies, textOf } from "./mcp-helpers.ts";
import { approve, closeRuns, envelope, lineOf, ready, removeMember, statusOf } from "./report-helpers.ts";

describe.skipIf(env.OWNER_DATABASE_URL === "")("publishing acts only for who still may", () => {
	let asma: TestUser; // an admin
	let bilal: TestUser; // a member of Asma's company
	let gul: TestUser; // an admin of another company
	beforeAll(async () => {
		const joined = await connectTestUser("bilal.authority2@example.com");
		[asma, gul] = await Promise.all([connectTestUser("asma.authority2@example.com"), connectTestUser("gul.authority2@example.com")]);
		await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?1, ?2, ?3, 'member', ?4)")
			.bind(crypto.randomUUID(), asma.orgId, joined.userId, new Date().toISOString()).run();
		bilal = await reconnect("bilal.authority2@example.com", asma.orgId);
	});
	afterEach(() => closeRuns(asma));
	afterAll(async () => {
		if (asma && gul) await removeCompanies([asma.orgId, gul.orgId]);
	});

	// Publishing fails once, and is tried again 10 seconds later. In between, somebody loses the right.
	it.each([
		["the approver is made a member", () => asma, () => setRole(asma, "member").then(() => () => setRole(asma, "admin")), "approved this report is no longer an admin"],
		["the approver is removed", () => bilal, () => removeMember(asma), "approved this report is no longer a member"],
		["the starter is removed", () => bilal, () => removeMember(bilal), "started this report is no longer a member"],
	] as const)("%s between the approval and publishing: nothing is published", async (_, starter, lose, reason) => {
		const { runId, run, begin } = await ready(starter());
		await using _run = run;
		await run.modify((m) => m.mockStepError({ name: "publish the report" }, new Error("down"), 1));
		const instance = await begin();
		// What approve_report sends. The tool itself would wait for the result.
		await instance.sendEvent({ type: APPROVAL_EVENT, payload: envelope(asma) });
		const giveBack = await lose();
		await run.waitForStatus("complete");
		await giveBack();
		expect(await run.getOutput()).toEqual({ published: false });
		expect(await lineOf(runId)).toMatchObject({ status: "refused", approved_by: null, stopped_reason: expect.stringContaining(reason) });
		// No longer approvable, and nobody sees the numbers, not even an admin.
		expect(textOf(await approve(asma, runId))).toContain("can't be approved any more, because its run is refused");
		expect(await statusOf(asma, runId)).toMatchObject({ status: "refused", summary: null });
	});

	it("an approval in another company's name is refused, even if it reaches the run", async () => {
		const { runId, run, begin } = await ready(asma);
		await using _run = run;
		const instance = await begin();
		await instance.sendEvent({ type: APPROVAL_EVENT, payload: envelope(gul) }); // an admin, but elsewhere
		await run.waitForStatus("complete");
		expect(await lineOf(runId)).toMatchObject({ status: "refused", stopped_reason: "The approval did not come from this company." });
	});
});
