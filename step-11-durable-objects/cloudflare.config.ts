import { bindings, defineConfig, exports } from "cf/config";
import { readSetting } from "./scripts/settings.ts";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// The Worker's public address. `npm run dev` and `npm test` run on this computer,
// so they use the local address instead.
// Steps 11 on run on a second Cloudflare account, so the name differs from step 10's.
const DEPLOYED_URL = "https://learn-mcp-step-11.owaisworkersdev.workers.dev";
const WORKER = "learn-mcp-step-11";
const LOCAL_URL = "http://localhost:5173";

const isLocal = (mode: string | undefined) => mode === "development" || mode === "test";

// On your computer the Worker connects straight to a Neon branch as sales_connector:
// step-11-dev for `npm run dev`, step-11-test for `npm test`. The strings hold a
// password, so they are read from .dev.vars and never written here.
const localString = (setting: string) =>
	readSetting(setting) ?? "postgresql://not-set:not-set@localhost:5432/not-set";
const localDatabase = (mode: string | undefined) =>
	localString(mode === "test" ? "CONNECTOR_TEST_DATABASE_URL" : "CONNECTOR_DATABASE_URL");

export default defineConfig(({ mode }) => ({
	worker: {
		// The Worker's name becomes part of its public URL.
		name: WORKER,
		compatibilityDate: "2026-12-30",
		entrypoint,
		// The Durable Object classes this Worker exports. The entry creates the class on the first
		// deploy; "sqlite" is its storage, and the only kind the free plan has.
		exports: { UserState: exports.durableObject({ storage: "sqlite" }) },
		env: {
			// Better Auth's register: users, sessions, OAuth clients, companies and members.
			// Auth data only; business data never goes here.
			AUTH_DB: bindings.d1({ id: "d5374b23-bc6b-4e97-abd7-e019ff86f9df" }),
			// A fast copy of each company's settings (Part 4). Neon holds the real ones.
			// Every key starts with the company, so two companies never share an entry.
			SETTINGS: bindings.kv({ id: "8a56eab6c4004270845a4af6bdb0b705" }),
			// Tokens are issued for `${BETTER_AUTH_URL}/mcp`, and only accepted there.
			BETTER_AUTH_URL: bindings.text(
				isLocal(mode) ? LOCAL_URL : DEPLOYED_URL,
			),
			// Set outside the code: `cf workers secrets update BETTER_AUTH_SECRET`, and .dev.vars locally.
			BETTER_AUTH_SECRET: bindings.secret(),
			// The users' diaries (src/user-state.ts): one object per user per company. Reach them only
			// through userState(), which takes the name from the verified token.
			USER_STATE: bindings.durableObject({ worker: WORKER, exportName: "UserState" }),
			// Workers AI, for embeddings (src/embeddings.ts). It has no copy on your computer, so
			// `npm run dev` calls the real one and uses the free daily allowance too.
			AI: bindings.ai({ dev: { remote: true } }),
			// Which embedder: tests use a simple stand-in that needs no network and no sign-in.
			EMBEDDINGS: bindings.text(mode === "test" ? "test" : "workers-ai"),
			// The business database, Neon Postgres, reached through Hyperdrive: Cloudflare keeps
			// a few connections to Neon open and lends them to requests. Hyperdrive holds the
			// sales_connector password, so the Worker has no database secret at all.
			// Query caching is OFF for this config: Hyperdrive's cache doesn't know which
			// company asked, so it could hand one company another's rows (book lesson 19.9).
			HYPERDRIVE: bindings.hyperdrive({
				id: "ef2856b6533f437bbe263430811da28b",
				// Only for local runs, so a deploy's build files never contain a password.
				...(isLocal(mode) && { dev: { connectionString: localDatabase(mode) } }),
			}),
			// The enterprise company's own Neon database (project learn-mcp-enterprise), with its own
			// password and pool. src/router.ts decides who goes there. Caching is off here too.
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "05cb75ab24a744f3b19c867352bea7cd",
				...(isLocal(mode) && { dev: { connectionString: localString("CONNECTOR_ENTERPRISE_TEST_DATABASE_URL") } }),
			}),
		},
	},
}));
