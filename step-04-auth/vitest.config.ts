import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [
		// config: true reads cloudflare.config.ts, so tests run the same Worker we deploy.
		cloudflareTest(async () => ({
			config: true,
			miniflare: {
				bindings: {
					// The D1 migrations, read here in Node and applied by test/apply-migrations.ts.
					TEST_MIGRATIONS: await readD1Migrations("./migrations"),
					// A test-only value, so the tests don't need your .dev.vars.
					BETTER_AUTH_SECRET: "test-secret-that-is-at-least-32-characters-long",
				},
			},
		})),
	],
	test: {
		setupFiles: ["./test/apply-migrations.ts"],
	},
});
