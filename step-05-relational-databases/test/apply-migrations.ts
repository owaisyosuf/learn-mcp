// Runs before the tests: gives the local test D1 Better Auth's tables.
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
