// The migration runner: applies the numbered SQL files in db/migrations/ to a Neon
// branch, in order, each one once.
//
//   npm run db:migrate        -> the branch in DATABASE_URL (your dev branch)
//   npm run db:migrate:test   -> the branch in TEST_DATABASE_URL (the test branch)
//
// It runs on your computer with Node, not in the Worker. The connection string comes
// from the environment or from .dev.vars, never from the code.
//
// How it remembers: a table, public.schema_migrations, holds one row per file that
// has run, with a checksum of the file. A file that already ran is skipped. If you
// edit a file after it ran, the checksum no longer matches and the runner stops:
// change the schema with a NEW numbered file instead, so every database stays the same.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { strictSsl } from "../src/db.ts";

const PROJECT_DIR = fileURLToPath(new URL("..", import.meta.url).href);
const MIGRATIONS_DIR = join(PROJECT_DIR, "db", "migrations");

// Any number, as long as every runner uses the same one: it stops two runs at once.
const LOCK_ID = 5_0505;

// Reads NAME from the environment, or else from .dev.vars (KEY=value lines).
export function readSetting(name: string): string | undefined {
	if (process.env[name]) return process.env[name];
	let text: string;
	try {
		text = readFileSync(join(PROJECT_DIR, ".dev.vars"), "utf8");
	} catch {
		return undefined;
	}
	for (const line of text.split(/\r?\n/)) {
		const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
		if (match?.[1] === name) return match[2]!.replace(/^["']|["']$/g, "") || undefined;
	}
	return undefined;
}

// The files to apply: 0001_name.sql, 0002_name.sql... sorted by their number.
function migrationFiles(): { name: string; sql: string; checksum: string }[] {
	return readdirSync(MIGRATIONS_DIR)
		.filter((file) => /^\d{4}_[a-z0-9_]+\.sql$/.test(file))
		.sort()
		.map((name) => {
			const sql = readFileSync(join(MIGRATIONS_DIR, name), "utf8").replace(/\r\n/g, "\n");
			return { name, sql, checksum: createHash("sha256").update(sql).digest("hex") };
		});
}

export async function runMigrations(
	connectionString: string,
	log: (line: string) => void = console.log,
): Promise<string[]> {
	const client = new pg.Client({ connectionString: strictSsl(connectionString) });
	client.on("error", (error) => log(`database connection error: ${error.message}`));
	await client.connect();
	const applied: string[] = [];
	try {
		await client.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
		await client.query(`
			CREATE TABLE IF NOT EXISTS public.schema_migrations (
				name       text PRIMARY KEY,
				checksum   text NOT NULL,
				applied_at timestamptz NOT NULL DEFAULT now()
			)`);
		const { rows } = await client.query<{ name: string; checksum: string }>(
			"SELECT name, checksum FROM public.schema_migrations",
		);
		const done = new Map(rows.map((row) => [row.name, row.checksum]));

		for (const file of migrationFiles()) {
			const previous = done.get(file.name);
			if (previous === file.checksum) continue;
			if (previous !== undefined) {
				throw new Error(
					`${file.name} has changed since it was applied. Never edit an applied migration: undo your edit and add a new numbered file.`,
				);
			}
			// One transaction per file: it applies completely, or not at all.
			await client.query("BEGIN");
			try {
				await client.query(file.sql);
				await client.query(
					"INSERT INTO public.schema_migrations (name, checksum) VALUES ($1, $2)",
					[file.name, file.checksum],
				);
				await client.query("COMMIT");
			} catch (error) {
				await client.query("ROLLBACK");
				throw new Error(`${file.name} failed, nothing from it was kept: ${String(error)}`);
			}
			applied.push(file.name);
			log(`applied ${file.name}`);
		}
		if (applied.length === 0) log("nothing to apply: the database is up to date");
		return applied;
	} finally {
		await client.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]).catch(() => {});
		await client.end();
	}
}

// Run from the command line: node scripts/migrate.ts [SETTING_NAME]
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	const setting = process.argv[2] ?? "DATABASE_URL";
	const url = readSetting(setting);
	if (!url) {
		console.error(`${setting} is not set. Add it to .dev.vars (see .dev.vars.example).`);
		process.exit(1);
	}
	// Say which database, but never print the password.
	console.log(`migrating ${new URL(url).host} (${setting})`);
	runMigrations(url).catch((error: unknown) => {
		console.error(String(error));
		process.exit(1);
	});
}
