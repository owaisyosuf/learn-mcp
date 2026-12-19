import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		// The Worker's name becomes part of its public URL.
		name: "learn-mcp-step-02",
		compatibilityDate: "2026-12-19",
		entrypoint,
		env: {
			// The shared store for notes: every copy of the Worker reads the same one.
			NOTES: bindings.kv({ id: "ea549ae0a59c474783d5b48cad934a05" }),
		},
	},
});
