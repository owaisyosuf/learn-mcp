import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { builtinModules } from "node:module";
import { defineConfig } from "vitest/config";
import { readSetting } from "./scripts/settings.ts";

// Node's own modules (net, tls, events...). pg asks for them with require(); the
// Workers runtime provides them (Node.js compatibility), so the bundle leaves them out.
const NODE_BUILT_INS = [
	...builtinModules,
	...builtinModules.map((name) => `node:${name}`),
	"cloudflare:sockets",
	"pg-native",
];

// The Neon branch the test run owns (the "step-14-test" branch), never step-14-dev or step-14.
const TEST_DATABASE_URL = readSetting("TEST_DATABASE_URL") ?? "";
// The same for the enterprise company's own database (project learn-mcp-enterprise-2).
const ENTERPRISE_TEST_DATABASE_URL = readSetting("ENTERPRISE_TEST_DATABASE_URL") ?? "";

export default defineConfig({
	plugins: [
		// config: true reads cloudflare.config.ts, so tests run the same Worker we deploy.
		cloudflareTest(async () => ({
			config: true,
			// Never reach Cloudflare from a test: no sign-in, no network, no AI usage.
			remoteBindings: false,
			miniflare: {
				bindings: {
					// The D1 migrations, read here in Node and applied by test/apply-migrations.ts.
					TEST_MIGRATIONS: await readD1Migrations("./migrations"),
					// A test-only value, so the tests don't need your .dev.vars.
					BETTER_AUTH_SECRET: "test-secret-that-is-at-least-32-characters-long",
					// The owner's string for the test branch: tests use it to prepare and check data.
					// The Worker itself never sees it: its HYPERDRIVE binding logs in as sales_connector.
					OWNER_DATABASE_URL: TEST_DATABASE_URL,
					OWNER_ENTERPRISE_DATABASE_URL: ENTERPRISE_TEST_DATABASE_URL,
				},
			},
		})),
	],
	test: {
		// pg is an old-style (CommonJS) package that loads its files with require().
		// The Workers test runtime can't do that file by file, so Vite bundles it first.
		deps: { optimizer: { ssr: { enabled: true, include: ["pg"], rolldownOptions: { external: NODE_BUILT_INS } } } },
		// The Neon branch is far away (one connection per query, across the world),
		// so a test that runs many queries needs more than the default 5 seconds, and
		// more again when every test file runs at once.
		testTimeout: 90_000,
		// The same for beforeAll, which signs users up and loads demo orders (default: 10 seconds).
		hookTimeout: 90_000,
		// Runs once in Node before any test: applies db/migrations to the test branch.
		globalSetup: ["./test/migrate-test-db.ts"],
		setupFiles: ["./test/apply-migrations.ts"],
	},
});
