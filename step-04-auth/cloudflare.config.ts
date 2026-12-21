import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// The Worker's public address. `npm run dev` and `npm test` run on this computer,
// so they use the local address instead.
const DEPLOYED_URL = "https://learn-mcp-step-04.owais-piaic.workers.dev";
const LOCAL_URL = "http://localhost:5173";

export default defineConfig(({ mode }) => ({
	worker: {
		// The Worker's name becomes part of its public URL.
		name: "learn-mcp-step-04",
		compatibilityDate: "2026-12-21",
		entrypoint,
		env: {
			// The shared store for notes: every copy of the Worker reads the same one.
			NOTES: bindings.kv({ id: "ec3fcb30dd934d7293444c2f601807b8" }),
			// Better Auth's register: users, sessions, OAuth clients, companies and members.
			// Auth data only; business data never goes here.
			AUTH_DB: bindings.d1({ id: "babe2f54-9da7-45ed-8770-89d3528f8bb4" }),
			// Tokens are issued for `${BETTER_AUTH_URL}/mcp`, and only accepted there.
			BETTER_AUTH_URL: bindings.text(
				mode === "development" || mode === "test" ? LOCAL_URL : DEPLOYED_URL,
			),
			// Set outside the code: `cf workers secrets update BETTER_AUTH_SECRET`, and .dev.vars locally.
			BETTER_AUTH_SECRET: bindings.secret(),
		},
	},
}));
