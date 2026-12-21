import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// The Worker's public address. `npm run dev` and `npm test` run on this computer,
// so they use the local address instead.
const DEPLOYED_URL = "https://learn-mcp-step-05.owais-piaic.workers.dev";
const LOCAL_URL = "http://localhost:5173";

export default defineConfig(({ mode }) => ({
	worker: {
		// The Worker's name becomes part of its public URL.
		name: "learn-mcp-step-05",
		compatibilityDate: "2026-12-21",
		entrypoint,
		env: {
			// Better Auth's register: users, sessions, OAuth clients, companies and members.
			// Auth data only; business data never goes here.
			AUTH_DB: bindings.d1({ id: "792d5f0e-016e-46dd-8c61-188fa2aca64c" }),
			// Tokens are issued for `${BETTER_AUTH_URL}/mcp`, and only accepted there.
			BETTER_AUTH_URL: bindings.text(
				mode === "development" || mode === "test" ? LOCAL_URL : DEPLOYED_URL,
			),
			// Set outside the code: `cf workers secrets update BETTER_AUTH_SECRET`, and .dev.vars locally.
			BETTER_AUTH_SECRET: bindings.secret(),
			// The business database: Neon Postgres. Neon is not part of Cloudflare, so the
			// Worker only holds its address and password, as a secret:
			// `cf workers secrets update DATABASE_URL`, and .dev.vars locally.
			// (Step 6 replaces this with a Hyperdrive binding.)
			DATABASE_URL: bindings.secret(),
		},
	},
}));
