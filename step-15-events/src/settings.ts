// A company's settings. Neon holds the real ones, behind row-level security. Workers KV holds
// a copy that is quick to read, under a key that starts with the company.
import type { Client } from "pg";
import { z } from "zod";
import { type TenantContext, tenantKey } from "./tenant.ts";

export const CURRENCIES = ["PKR", "USD", "EUR", "GBP", "AED", "SAR", "QAR", "INR", "BDT", "CNY"] as const;

export const settingsSchema = z.object({
	currency: z.string(),
	fiscal_year_start_month: z.number(),
	sales_threshold: z.number().nullable(),
});
export type Settings = z.infer<typeof settingsSchema>;

// The same defaults as the columns in migration 0009.
export const DEFAULT_SETTINGS: Settings = { currency: "PKR", fiscal_year_start_month: 1, sales_threshold: null };

export type SettingsChange = { [K in keyof Settings]?: Settings[K] | undefined };

// Runs work in the company's own transaction (the `db` door in index.ts).
export type Db = <T>(work: (client: Client) => Promise<T>) => Promise<T>;

// How long a copy may live if clearing it ever fails or loses a race with a slow reader.
const COPY_SECONDS = 300;

const COLUMNS = "currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold";

// The copy in KV if there is a good one, otherwise the row in Neon (which then becomes the copy).
export async function getSettings(cache: KVNamespace, tenant: TenantContext, db: Db): Promise<Settings> {
	const key = tenantKey(tenant, "settings");
	// KV only makes this faster, so if it fails or holds something odd, ask the database.
	const copy = settingsSchema.safeParse(await cache.get(key, "json").catch(() => null));
	if (copy.success) return copy.data;

	const settings = await db(async (client) => {
		const { rows } = await client.query<Settings>(`SELECT ${COLUMNS} FROM company_settings WHERE org_id = $1`, [tenant.orgId]);
		return rows[0] ?? DEFAULT_SETTINGS;
	});
	await cache.put(key, JSON.stringify(settings), { expirationTtl: COPY_SECONDS }).catch(logCacheError);
	return settings;
}

// Saves only what was given, then throws the copy away so the next read is fresh.
export async function updateSettings(cache: KVNamespace, tenant: TenantContext, db: Db, change: SettingsChange): Promise<Settings> {
	const saved = await db(async (client) => {
		const { rows } = await client.query<Settings>(
			// One statement, so two admins saving at once can't undo each other's other fields.
			`INSERT INTO company_settings AS s (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
			 VALUES ($1, coalesce($2, 'PKR'), coalesce($3::smallint, 1), $4, $6)
			 ON CONFLICT (org_id) DO UPDATE SET
			   currency = coalesce($2, s.currency),
			   fiscal_year_start_month = coalesce($3::smallint, s.fiscal_year_start_month),
			   -- null is a real value here ("not set"), so $5 says whether one was given.
			   sales_threshold = CASE WHEN $5::boolean THEN $4 ELSE s.sales_threshold END,
			   updated_by = $6,
			   updated_at = now()
			 RETURNING ${COLUMNS}`,
			[
				tenant.orgId,
				change.currency ?? null,
				change.fiscal_year_start_month ?? null,
				change.sales_threshold ?? null,
				change.sales_threshold !== undefined,
				tenant.userId,
			],
		);
		return rows[0]!;
	});
	// After the commit: earlier, a reader could put the old values straight back.
	await cache.delete(tenantKey(tenant, "settings")).catch(logCacheError);
	return saved;
}

function logCacheError(error: unknown): void {
	console.error("settings cache failed", { name: (error as Error)?.name });
}
