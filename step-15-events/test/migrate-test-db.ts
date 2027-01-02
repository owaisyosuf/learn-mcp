// Runs in Node, once, before the tests: brings both Neon test databases up to date
// with db/migrations, using the same runner as `npm run db:migrate`.
import { DATABASES } from "../db/databases.ts";
import { runMigrations } from "../scripts/migrate.ts";
import { readSetting } from "../scripts/settings.ts";

export default async function setup(): Promise<void> {
	await Promise.all(
		DATABASES.filter((database) => database.use === "test").map(async ({ owner }) => {
			const url = readSetting(owner);
			if (url) await runMigrations(url, () => {}); // without it, the database tests skip themselves
		}),
	);
}
