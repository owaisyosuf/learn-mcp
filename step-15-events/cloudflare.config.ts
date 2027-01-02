import { bindings, defineConfig, exports, triggers } from "cf/config";
import { readSetting } from "./scripts/settings.ts";
import type { EventMessage } from "./src/events.ts";
import type { ImportMessage } from "./src/imports.ts";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// The Worker's public address. `npm run dev` and `npm test` run on this computer,
// so they use the local address instead.
// Steps 11 on run on a second Cloudflare account, so the name differs from step 10's.
const DEPLOYED_URL = "https://learn-mcp-step-15.owaisworkersdev.workers.dev";
const WORKER = "learn-mcp-step-15";
const LOCAL_URL = "http://localhost:5173";

const isLocal = (mode: string | undefined) => mode === "development" || mode === "test";

// On your computer the Worker connects straight to a Neon branch as sales_connector:
// step-15-dev for `npm run dev`, step-15-test for `npm test`. The strings hold a
// password, so they are read from .dev.vars and never written here.
const localString = (setting: string) =>
	readSetting(setting) ?? "postgresql://not-set:not-set@localhost:5432/not-set";
const localDatabase = (mode: string | undefined) =>
	localString(mode === "test" ? "CONNECTOR_TEST_DATABASE_URL" : "CONNECTOR_DATABASE_URL");

export default defineConfig(({ mode }) => ({
	worker: {
		// The Worker's name becomes part of its public URL.
		name: WORKER,
		// The newest date the installed local runtime supports; a later one stops the tests from starting.
		compatibilityDate: "2026-12-30",
		entrypoint,
		// The Durable Object classes this Worker exports. The entry creates the class on the first
		// deploy; "sqlite" is its storage, and the only kind the free plan has.
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
			// The long job behind start_sales_report (src/report-workflow.ts). Its name must be unique in the
			// account, so it has the step number too. At most 5 runs work at once, to spare Neon's connections.
			GenerateSalesReport: exports.workflow({ name: `${WORKER}-generate-sales-report`, concurrency: { limit: 5 } }),
		},
		// Who empties the queues: this same Worker, in the queue() handler of src/index.ts.
		triggers: [
			triggers.queue({
				name: `${WORKER}-order-imports`,
				// Messages per call. Each one is already 50 rows, so a few are enough work for one call.
				maxBatchSize: 2,
				// Don't wait long for a second message: somebody is waiting for their import.
				maxBatchTimeout: 2,
				// Calls at the same time, so a big import can't use up Neon's connections.
				maxConcurrency: 5,
				// After the first try, three more (30, 60 and 90 seconds apart). Then it goes to:
				maxRetries: 3,
				deadLetterQueue: `${WORKER}-order-imports-dlq`,
			}),
			// Messages that failed every time. This consumer writes their rows down as failed, so the import
			// finishes. If the database is still down it keeps trying, every 10 minutes.
			triggers.queue({ name: `${WORKER}-order-imports-dlq`, maxBatchSize: 2, maxBatchTimeout: 5, maxConcurrency: 1, maxRetries: 100 }),
			// Events on their way to the people who wait for them (src/event-consumer.ts). After the first
			// try, four more within about 8 minutes, so a receiver that is down for a moment loses nothing.
			triggers.queue({ name: `${WORKER}-events`, maxBatchSize: 5, maxBatchTimeout: 1, maxConcurrency: 2, maxRetries: 4, deadLetterQueue: `${WORKER}-events-dlq` }),
			triggers.queue({ name: `${WORKER}-events-dlq`, maxBatchSize: 5, maxBatchTimeout: 5, maxConcurrency: 1, maxRetries: 100 }),
			// Once an hour, at minute 7: looks for events that were saved and never reached the queue.
			triggers.scheduled({ schedule: "7 * * * *" }),
		],
		env: {
			// Better Auth's register: users, sessions, OAuth clients, companies and members.
			// Auth data only; business data never goes here.
			AUTH_DB: bindings.d1({ id: "db4f4015-ff16-48ad-922a-1c02e11c265c" }),
			// A fast copy of each company's settings (Part 4). Neon holds the real ones.
			// Every key starts with the company, so two companies never share an entry.
			SETTINGS: bindings.kv({ id: "9b24f22ad8da4caa9bd74c273bf1296d" }),
			// Tokens are issued for `${BETTER_AUTH_URL}/mcp`, and only accepted there.
			BETTER_AUTH_URL: bindings.text(
				isLocal(mode) ? LOCAL_URL : DEPLOYED_URL,
			),
			// Set outside the code: `cf workers secrets update BETTER_AUTH_SECRET`, and .dev.vars locally.
			BETTER_AUTH_SECRET: bindings.secret(),
			// The users' diaries (src/user-state.ts): one object per user per company. Reach them only
			// through userState(), which takes the name from the verified token.
			USER_STATE: bindings.durableObject({ worker: WORKER, exportName: "UserState" }),
			// Where bulk_import_orders puts its rows (src/imports.ts). The step number in the name keeps
			// a later step's Worker from taking this step's messages.
			ORDER_IMPORTS: bindings.queue<ImportMessage>({ name: `${WORKER}-order-imports` }),
			// Where a saved order's events go (src/events.ts), so a slow receiver never holds up create_order.
			EVENTS: bindings.queue<EventMessage>({ name: `${WORKER}-events` }),
			// Starts and looks up report runs (src/reports.ts).
			SALES_REPORTS: bindings.workflow({ name: `${WORKER}-generate-sales-report`, worker: WORKER, exportName: "GenerateSalesReport" }),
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
				id: "7278781696124c9c9d103c07a1442d0b",
				// Only for local runs, so a deploy's build files never contain a password.
				...(isLocal(mode) && { dev: { connectionString: localDatabase(mode) } }),
			}),
			// The enterprise company's own Neon database (project learn-mcp-enterprise-2), with its own
			// password and pool. src/router.ts decides who goes there. Caching is off here too.
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "4105be811c4b4456b6b6f3884ec455fb",
				...(isLocal(mode) && { dev: { connectionString: localString("CONNECTOR_ENTERPRISE_TEST_DATABASE_URL") } }),
			}),
		},
	},
}));
