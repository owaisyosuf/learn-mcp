// Puts a company on a tier. You run it from your computer; no tool can do this.
//
//   npm run db:tier -- <org ID> enterprise HYPERDRIVE_ENTERPRISE [SETTING_NAME]
//   npm run db:tier -- <org ID> shared     HYPERDRIVE            [SETTING_NAME]
//
// SETTING_NAME is the SHARED database that holds the tenants list: STEP12_DATABASE_URL (live)
// unless you say otherwise.
import pg from "pg";
import { DATABASES } from "../db/databases.ts";
import { inTenant, strictSsl } from "../src/db.ts";
import { DATABASE_BINDINGS } from "../src/router.ts";
import { readSetting } from "./settings.ts";

const [orgId, tier, binding, setting = "STEP12_DATABASE_URL"] = process.argv.slice(2);
const catalog = DATABASES.find((database) => database.owner === setting && database.binding === "HYPERDRIVE");
const url = catalog && readSetting(setting);
if (!orgId || !tier || !(DATABASE_BINDINGS as readonly (string | undefined)[]).includes(binding) || !catalog || !url) {
	console.error(`Usage: npm run db:tier -- <org ID> <shared|enterprise> <${DATABASE_BINDINGS.join("|")}> [SETTING_NAME]`);
	process.exit(1);
}

async function withOwner<T>(connectionString: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
	const client = new pg.Client({ connectionString: strictSsl(connectionString) });
	client.on("error", (error) => console.error(`database connection error: ${error.message}`));
	await client.connect();
	try {
		return await work(client);
	} finally {
		await client.end();
	}
}

await withOwner(url, async (client) => {
	const now = await inTenant(client, orgId, async (db) => {
		const { rows } = await db.query<{ database_binding: string }>("SELECT database_binding FROM tenants WHERE org_id = $1", [orgId]);
		return rows[0]?.database_binding ?? "HYPERDRIVE";
	});
	if (now !== binding) {
		// Changing the list moves no rows: the old ones would stay behind, out of the company's sight.
		const old = DATABASES.find((database) => database.use === catalog.use && database.binding === now);
		const oldUrl = old && readSetting(old.owner);
		if (!oldUrl) throw new Error(`Can't check ${now} for rows this company would leave behind. Is its setting in .dev.vars?`);
		const rowsLeft = await withOwner(oldUrl, (db) =>
			inTenant(db, orgId, async () => (await db.query<{ n: number }>("SELECT (SELECT count(*) FROM customers WHERE org_id = $1)::int + (SELECT count(*) FROM company_settings WHERE org_id = $1)::int + (SELECT count(*) FROM company_playbook WHERE org_id = $1)::int AS n", [orgId])).rows[0]!.n),
		);
		if (rowsLeft > 0) throw new Error(`This company already has data, settings or a playbook in ${now}. Copy it to ${binding} first; nothing was changed.`);
	}
	await inTenant(client, orgId, (db) =>
		db.query(
			`INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, $2, $3)
			 ON CONFLICT (org_id) DO UPDATE SET tier = excluded.tier, database_binding = excluded.database_binding`,
			[orgId, tier, binding],
		),
	);
	console.log(`company ${orgId} is now on the ${tier} tier (${binding}), on ${new URL(url).host}`);
}).catch((error: unknown) => {
	console.error(String(error));
	process.exit(1);
});
