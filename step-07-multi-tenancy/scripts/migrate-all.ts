// Brings EVERY tenant database up to date in one run, shared and dedicated:
//
//   npm run db:migrate:all           -> dev, test and live
//   npm run db:migrate:all -- live   -> only the live ones (before a deploy)
//
// One failure doesn't stop the others, but the run then ends with an error and says which
// database is behind.
import pg from "pg";
import { DATABASES } from "../db/databases.ts";
import { strictSsl } from "../src/db.ts";
import { runMigrations } from "./migrate.ts";
import { readSetting } from "./settings.ts";

const only = process.argv[2];
const chosen = DATABASES.filter((database) => !only || database.use === only);
if (chosen.length === 0) {
	console.error(`No databases called "${only}". Use dev, test or live, or leave it out.`);
	process.exit(1);
}

// Two settings with the same address mean a string was pasted on the wrong line, and two
// "separate" databases would really be one. Stop before touching anything.
const addresses = new Map<string, string>();
for (const { owner } of DATABASES) {
	const url = readSetting(owner);
	if (!url) continue;
	const { host } = new URL(url);
	const other = addresses.get(host);
	if (other) {
		console.error(`${owner} and ${other} are the same database (${host}). Fix .dev.vars first. Nothing was migrated.`);
		process.exit(1);
	}
	addresses.set(host, owner);
}

let failed = false;
for (const { use, binding, owner } of chosen) {
	const label = `${use} ${binding} (${owner})`;
	const url = readSetting(owner);
	if (!url) {
		console.error(`${label}: not set in .dev.vars, so it was NOT migrated`);
		failed = true;
		continue;
	}
	try {
		await runMigrations(url, (line) => console.log(`${label}: ${line}`));
	} catch (error) {
		console.error(`${label}: ${String(error)}`);
		failed = true;
	}
}

// Does the live tenants list name a database that this script doesn't know?
const catalog = readSetting("STEP07_DATABASE_URL");
if (catalog && !failed && chosen.some((database) => database.use === "live")) {
	const client = new pg.Client({ connectionString: strictSsl(catalog) });
	client.on("error", (error) => console.error(`database connection error: ${error.message}`));
	await client.connect();
	try {
		const { rows } = await client.query<{ database_binding: string }>("SELECT DISTINCT database_binding FROM tenants");
		const known = new Set<string>(DATABASES.filter((d) => d.use === "live").map((d) => d.binding));
		for (const { database_binding } of rows) {
			if (known.has(database_binding)) continue;
			console.error(`${database_binding} is in the tenants table but not in db/databases.ts, so it was NOT migrated`);
			failed = true;
		}
	} finally {
		await client.end();
	}
}
process.exit(failed ? 1 : 0);
