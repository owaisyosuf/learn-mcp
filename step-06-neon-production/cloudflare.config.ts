import { bindings, defineConfig } from "cf/config";
import { readSetting } from "./scripts/settings.ts";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// The Worker's public address. `npm run dev` and `npm test` run on this computer,
// so they use the local address instead.
const DEPLOYED_URL = "https://learn-mcp-step-06.owais-piaic.workers.dev";
const LOCAL_URL = "http://localhost:5173";

const isLocal = (mode: string | undefined) => mode === "development" || mode === "test";

// On your computer the Worker connects straight to a Neon branch as sales_connector:
// step-06-dev for `npm run dev`, step-06-test for `npm test`. The strings hold a
// password, so they are read from .dev.vars and never written here.
const localDatabase = (mode: string | undefined) =>
	readSetting(mode === "test" ? "CONNECTOR_TEST_DATABASE_URL" : "CONNECTOR_DATABASE_URL") ??
	"postgresql://not-set:not-set@localhost:5432/not-set";

export default defineConfig(({ mode }) => ({
	worker: {
		// The Worker's name becomes part of its public URL.
		name: "learn-mcp-step-06",
		compatibilityDate: "2026-12-24",
		entrypoint,
		env: {
			// Better Auth's register: users, sessions, OAuth clients, companies and members.
			// Auth data only; business data never goes here.
			AUTH_DB: bindings.d1({ id: "dda5a66c-2137-4c0e-8ffe-d426d1c38cfd" }),
			// Tokens are issued for `${BETTER_AUTH_URL}/mcp`, and only accepted there.
			BETTER_AUTH_URL: bindings.text(
				isLocal(mode) ? LOCAL_URL : DEPLOYED_URL,
			),
			// Set outside the code: `cf workers secrets update BETTER_AUTH_SECRET`, and .dev.vars locally.
			BETTER_AUTH_SECRET: bindings.secret(),
			// The business database, Neon Postgres, reached through Hyperdrive: Cloudflare keeps
			// a few connections to Neon open and lends them to requests. Hyperdrive holds the
			// sales_connector password, so the Worker has no database secret at all.
			// Query caching is OFF for this config: Hyperdrive's cache doesn't know which
			// company asked, so it could hand one company another's rows (book lesson 19.9).
			HYPERDRIVE: bindings.hyperdrive({
				id: "0f924287bcaf40d6948e7c469c9eefae",
				// Only for local runs, so a deploy's build files never contain a password.
				...(isLocal(mode) && { dev: { connectionString: localDatabase(mode) } }),
			}),
		},
	},
}));
