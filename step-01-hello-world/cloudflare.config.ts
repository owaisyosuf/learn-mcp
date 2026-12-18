import { defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		// The Worker's name becomes part of its public URL.
		name: "learn-mcp-step-01",
		compatibilityDate: "2026-12-18",
		entrypoint,
	},
});
