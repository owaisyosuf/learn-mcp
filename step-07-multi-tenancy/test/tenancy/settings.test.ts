// Company settings: saved in Neon, copied in KV, and the copy cleared on every change.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../../src/db.ts";
import { tenantKey } from "../../src/tenant.ts";
import { connectTestUser, type TestUser } from "../auth-helpers.ts";
import { call, removeCompanies, textOf } from "../mcp-helpers.ts";

describe.skipIf(env.OWNER_DATABASE_URL === "")("company settings", () => {
	let admin: TestUser;
	const settings = async () => (await call(admin, "get_company_settings")).result?.structuredContent;
	const update = (args: Record<string, unknown>) => call(admin, "update_company_settings", args);

	beforeAll(async () => {
		admin = await connectTestUser("admin.settings@example.com");
	});
	afterAll(async () => {
		if (admin) await removeCompanies([admin.orgId]);
	});

	it("start with the defaults", async () => {
		expect(await settings()).toEqual({ currency: "PKR", fiscal_year_start_month: 1, sales_threshold: null });
	});

	it("change only what was sent, and the next read is never the old copy", async () => {
		expect((await update({ currency: "AED", sales_threshold: 50000.5 })).result?.isError).toBeFalsy();
		expect(await settings()).toEqual({ currency: "AED", fiscal_year_start_month: 1, sales_threshold: 50000.5 });
		await update({ fiscal_year_start_month: 7 });
		expect(await settings()).toEqual({ currency: "AED", fiscal_year_start_month: 7, sales_threshold: 50000.5 });
		await update({ sales_threshold: null });
		expect(await settings()).toEqual({ currency: "AED", fiscal_year_start_month: 7, sales_threshold: null });
	});

	it("really are read from the copy, and a damaged copy is ignored", async () => {
		const key = tenantKey(admin, "settings");
		await settings();
		await withDb(env.OWNER_DATABASE_URL, (db) =>
			db.query("UPDATE company_settings SET currency = 'EUR' WHERE org_id = $1", [admin.orgId]),
		);
		expect(await settings()).toMatchObject({ currency: "AED" }); // the copy
		await env.SETTINGS.put(key, '{"currency": 5}');
		expect(await settings()).toMatchObject({ currency: "EUR" }); // the database
	});

	it("refuse nothing, nonsense and values outside the limits", async () => {
		expect(textOf(await update({}))).toContain("Nothing to change");
		for (const bad of [{ currency: "RUPEES" }, { fiscal_year_start_month: 13 }, { sales_threshold: -1 }]) {
			const reply = await update(bad);
			expect(Boolean(reply.error ?? reply.result?.isError), JSON.stringify(bad)).toBe(true);
		}
	});
});
