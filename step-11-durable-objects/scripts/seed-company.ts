// Gives your own company the demo sales data:
//
//   npm run db:seed -- <your company's org ID>
//
// The org ID is the company you were put in when you signed up (step 4). It is in
// the token's org_id, and in the organization table of the sign-in database (D1).
// Uses DATABASE_URL from the environment or .dev.vars.
import pg from "pg";
import { copyDemoData } from "../db/seed-demo.ts";
import { inTenant, strictSsl } from "../src/db.ts";
import { readSetting } from "./settings.ts";

const orgId = process.argv[2];
const setting = process.argv[3] ?? "DATABASE_URL";
const url = readSetting(setting);
if (!orgId || !url) {
	console.error("Usage: npm run db:seed -- <org ID> [SETTING_NAME]  (needs DATABASE_URL in .dev.vars)");
	process.exit(1);
}

const client = new pg.Client({ connectionString: strictSsl(url) });
client.on("error", (error) => console.error(`database connection error: ${error.message}`));
await client.connect();
try {
	await copyDemoData(client, orgId);
	const { rows } = await inTenant(client, orgId, (db) =>
		db.query<{ orders: number }>("SELECT count(*)::int AS orders FROM orders WHERE org_id = $1", [orgId]),
	);
	console.log(`company ${orgId} on ${new URL(url).host} now has ${rows[0]!.orders} orders`);
} finally {
	await client.end();
}
