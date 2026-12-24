// Gives sales_connector (migration 0005) a password on each of this step's branches,
// and writes it to .dev.vars. It never prints a password.
//
//   npm run db:connector              -> branches that don't have one in .dev.vars yet
//   npm run db:connector -- --rotate  -> new passwords everywhere (then update Hyperdrive too)
//
// Each branch gets its own password, so a leaked dev password opens nothing else.
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import { strictSsl } from "../src/db.ts";
import { DEV_VARS, readSetting } from "./settings.ts";

const ROLE = "sales_connector";
const BRANCHES = [
	{ owner: "DATABASE_URL", save: "CONNECTOR_DATABASE_URL", as: "url" },
	{ owner: "TEST_DATABASE_URL", save: "CONNECTOR_TEST_DATABASE_URL", as: "url" },
	// Production: Hyperdrive asks for the password on its own.
	{ owner: "STEP06_DATABASE_URL", save: "CONNECTOR_STEP06_PASSWORD", as: "password" },
] as const;

function saveSetting(name: string, value: string): void {
	const lines = readFileSync(DEV_VARS, "utf8").trimEnd().split(/\r?\n/);
	const at = lines.findIndex((line) => line.startsWith(`${name}=`));
	if (at === -1) lines.push("", `${name}=${value}`);
	else lines[at] = `${name}=${value}`;
	writeFileSync(DEV_VARS, `${lines.join("\n")}\n`);
}

const rotate = process.argv.includes("--rotate");

for (const branch of BRANCHES) {
	const ownerUrl = readSetting(branch.owner);
	if (!ownerUrl) {
		console.log(`${branch.owner} is not set, skipped`);
		continue;
	}
	if (readSetting(branch.save) && !rotate) {
		console.log(`${branch.save} is already set, kept`);
		continue;
	}
	const client = new pg.Client({ connectionString: strictSsl(ownerUrl) });
	client.on("error", (error) => console.error(`database connection error: ${error.message}`));
	await client.connect();
	try {
		const { rowCount } = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [ROLE]);
		if (!rowCount) {
			console.log(`${branch.owner}: no ${ROLE} yet, run its migration first`);
			continue;
		}
		const password = randomBytes(32).toString("base64url");
		// ALTER ROLE can't take $1 parameters, so quote the value safely instead.
		await client.query(`ALTER ROLE ${ROLE} WITH LOGIN PASSWORD ${client.escapeLiteral(password)}`);

		const url = new URL(ownerUrl);
		url.username = ROLE;
		url.password = password;
		url.search = "?sslmode=require";
		saveSetting(branch.save, branch.as === "url" ? url.toString() : password);
		console.log(`${ROLE} can log in to ${url.host}; saved as ${branch.save}`);
	} finally {
		await client.end();
	}
}
