// Creates this step's two Hyperdrive configs, query caching OFF. YOU run it, in your own
// terminal, because the request holds the database passwords:
//
//   npm run hyperdrive:create
//
// It reads the passwords from .dev.vars (npm run db:connector put them there), so nothing has
// to be copied by hand, and it prints only each config's name and ID.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DATABASES } from "../db/databases.ts";
import { readSetting } from "./settings.ts";

const PROJECT_DIR = fileURLToPath(new URL("..", import.meta.url).href);
const cfPackage = join(PROJECT_DIR, "node_modules", "cf", "package.json");
const { bin } = JSON.parse(readFileSync(cfPackage, "utf8")) as { bin: string | Record<string, string> };
const cf = join(dirname(cfPackage), typeof bin === "string" ? bin : bin.cf!);

const NAMES = { HYPERDRIVE: "learn-mcp-step-08", HYPERDRIVE_ENTERPRISE: "learn-mcp-step-08-enterprise" } as const;

for (const { binding, owner, connector } of DATABASES.filter((database) => database.use === "live")) {
	const ownerUrl = readSetting(owner);
	const password = readSetting(connector);
	if (!ownerUrl || !password) {
		console.error(`${binding}: ${owner} or ${connector} is missing in .dev.vars. Nothing was created for it.`);
		process.exitCode = 1;
		continue;
	}
	const { hostname, pathname } = new URL(ownerUrl);
	const body = JSON.stringify({
		name: NAMES[binding],
		origin: { scheme: "postgres", host: hostname, port: 5432, database: pathname.slice(1), user: "sales_connector", password },
		// Hyperdrive's cache doesn't know which company asked, so it must stay off.
		caching: { disabled: true },
	});
	// Started directly, not through a shell, so no quote or symbol is changed on the way.
	const run = spawnSync(process.execPath, [cf, "hyperdrive", "create", "--body", body, ...process.argv.slice(2)], {
		cwd: PROJECT_DIR,
		encoding: "utf8",
	});
	const output = `${run.stdout}\n${run.stderr}`.replaceAll(password, "***");
	const id = output.match(/"id":\s*"([0-9a-f]{32})"/)?.[1];
	if (run.status === 0 && id) console.log(`${binding}: created ${NAMES[binding]}, ID ${id}`);
	else {
		console.error(`${binding}: not confirmed. cf said:\n${output}`);
		process.exitCode = 1;
	}
}
