// Reads the local settings: from the environment, or else from .dev.vars, which is
// git-ignored. Used by the scripts, cloudflare.config.ts and vitest.config.ts, never
// by the Worker itself.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const DEV_VARS = fileURLToPath(new URL("../.dev.vars", import.meta.url).href);

export function readSetting(name: string): string | undefined {
	if (process.env[name]) return process.env[name];
	let text: string;
	try {
		text = readFileSync(DEV_VARS, "utf8");
	} catch {
		return undefined;
	}
	for (const line of text.split(/\r?\n/)) {
		const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
		if (match?.[1] === name) return match[2]!.replace(/^["']|["']$/g, "") || undefined;
	}
	return undefined;
}
