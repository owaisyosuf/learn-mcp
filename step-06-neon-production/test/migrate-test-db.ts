// Runs in Node, once, before the tests: brings the Neon test branch up to date
// with db/migrations, using the same runner as `npm run db:migrate`.
import { runMigrations } from "../scripts/migrate.ts";
import { readSetting } from "../scripts/settings.ts";

export default async function setup(): Promise<void> {
	const url = readSetting("TEST_DATABASE_URL");
	if (!url) return; // the database tests skip themselves
	await runMigrations(url, () => {});
}
