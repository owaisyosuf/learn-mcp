// Shared by the tests of the import consumer: starting an import, handing its messages over, and
// looking at what came of it.
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { forTenant, withDb } from "../src/db.ts";
import { consumeImports } from "../src/import-consumer.ts";
import { type ImportMessage, importStatus, startImport } from "../src/imports.ts";
import { tenantDatabase } from "../src/router.ts";
import { loadTenant, type TenantContext } from "../src/tenant.ts";
import type { TestUser } from "./auth-helpers.ts";

export const QUEUE = "learn-mcp-step-14-order-imports";
const HEADER = "order_date,customer_email,product,quantity,unit_price";
export const good = (quantity: number) => `2024-03-05,zain@zaindist.pk,Black Tea 500g,${quantity},512.50`;
export const csvOf = (...lines: string[]) => [HEADER, ...lines].join("\n");

export async function deliver(messages: unknown[], { queue = QUEUE, attempts = 1, stores = env as Parameters<typeof consumeImports>[1] } = {}) {
	const batch = createMessageBatch(queue, messages.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts, body })));
	await consumeImports(batch, stores);
	return getQueueResult(batch, createExecutionContext());
}

const as = async (user: TestUser): Promise<TenantContext> => {
	const result = await loadTenant(env, user);
	if (!result.ok) throw new Error(result.reason);
	return result.tenant;
};
// Starts an import and keeps its messages instead of queueing them.
export const start = async (user: TestUser, csv: string) => {
	const tenant = await as(user);
	const messages: ImportMessage[] = [];
	const started = await startImport(
		(work) => forTenant(tenantDatabase(env, tenant), work),
		{ sendBatch: async (sent) => (messages.push(...Array.from(sent, (m) => m.body)), undefined as never) },
		tenant,
		csv,
	);
	return { id: started.import_id, messages };
};
export const ordersOf = (orgId: string, importId: string) =>
	withDb(env.OWNER_DATABASE_URL, async (db) =>
		(await db.query<{ import_row: number; order_no: string; order_date: string; created_by: string; quantity: number; unit_price: string }>(
			`SELECT o.import_row, o.order_no, o.order_date::text, o.created_by, i.quantity, i.unit_price::text
			 FROM orders o JOIN order_items i USING (org_id, order_id) WHERE o.org_id = $1 AND o.import_id = $2 ORDER BY o.import_row`,
			[orgId, importId],
		)).rows,
	);
export const statusOf = (user: TestUser, importId: string, userId = user.userId) =>
	withDb(env.OWNER_DATABASE_URL, (db) => importStatus(db, user.orgId, userId, importId));
export const setRole = (user: TestUser, role: string) =>
	env.AUTH_DB.prepare("UPDATE member SET role = ?1 WHERE userId = ?2 AND organizationId = ?3").bind(role, user.userId, user.orgId).run();
