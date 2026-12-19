import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
	// config: true reads cloudflare.config.ts, so tests run the same Worker we deploy.
	plugins: [cloudflareTest({ config: true })],
});
