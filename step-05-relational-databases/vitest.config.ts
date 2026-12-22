import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { builtinModules } from "node:module";
import { defineConfig } from "vitest/config";
import { readSetting } from "./scripts/migrate.ts";

// Node's own modules (net, tls, events...). pg asks for them with require(); the
// Workers runtime provides them (Node.js compatibility), so the bundle leaves them out.
const NODE_BUILT_INS = [
	...builtinModules,
	...builtinModules.map((name) => `node:${name}`),
	"cloudflare:sockets",
	"pg-native",
];

// The Neon branch the test run owns (the "test" branch), never your dev or step-05 branch.
const TEST_DATABASE_URL = readSetting("TEST_DATABASE_URL") ?? "";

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
					// Inside the tests, the Worker's DATABASE_URL points at the test branch.
					DATABASE_URL: TEST_DATABASE_URL,
				},
			},
		})),
	],
	test: {
		// pg is an old-style (CommonJS) package that loads its files with require().
		// The Workers test runtime can't do that file by file, so Vite bundles it first.
		deps: { optimizer: { ssr: { enabled: true, include: ["pg"], rolldownOptions: { external: NODE_BUILT_INS } } } },
		// The Neon branch is far away (one connection per query, across the world),
		// so a test that runs many queries needs more than the default 5 seconds.
		testTimeout: 30_000,
		// Runs once in Node before any test: applies db/migrations to the test branch.
		globalSetup: ["./test/migrate-test-db.ts"],
		setupFiles: ["./test/apply-migrations.ts"],
	},
});
