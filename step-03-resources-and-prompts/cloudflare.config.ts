import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		// The Worker's name becomes part of its public URL.
		name: "learn-mcp-step-03",
		compatibilityDate: "2026-12-19",
		entrypoint,
		env: {
			// The shared store for notes: every copy of the Worker reads the same one.
			NOTES: bindings.kv({ id: "4171a1a8bfa942b49dc3952c4f83565f" }),
		},
	},
});
