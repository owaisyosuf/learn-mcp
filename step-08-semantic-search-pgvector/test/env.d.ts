// The test-only bindings added in vitest.config.ts.
declare namespace Cloudflare {
	interface Env {
		TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
		OWNER_DATABASE_URL: string;
		OWNER_ENTERPRISE_DATABASE_URL: string;
	}
}

// A file's own text: `import text from "./file.ts?raw"` (Vite).
declare module "*?raw" {
	const text: string;
	export default text;
}
declare module "*.md?raw" {
	const text: string;
	export default text;
}
