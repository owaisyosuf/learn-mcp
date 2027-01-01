// The queue's side of an import: it takes messages off the queue and turns their rows into orders.
// It runs with no user waiting, maybe long after bulk_import_orders answered.
//
// A queue delivers each message AT LEAST once, so everything here can run twice:
//   - one message is one transaction: all its rows are settled together, or none;
//   - a row that already has an order or a failure is left alone.
//
// What goes wrong decides what happens next:
//   - a bad row (no such customer, quantity "abc")  -> written down as failed. Trying again can't help.
//   - the user lost the right to import            -> the whole import stops. Trying again can't help.
//   - the database or the network failed           -> the message is retried, then goes to the
//                                                     dead-letter queue, whose consumer is below.
import type { Client } from "pg";
import { z } from "zod";
import { forTenant, logDbError } from "./db.ts";
import { IMPORT_COLUMNS, type ImportMessage, type ImportRow } from "./imports.ts";
import { type DatabaseEnv, tenantDatabase } from "./router.ts";
import { companyDatabase, loadTenant, type TenantStores } from "./tenant.ts";
import { MAX_QUANTITY } from "./widget-data.ts";

type Stores = TenantStores & DatabaseEnv;

const messageSchema = z.object({
	envelope: z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string() }),
	importId: z.string().min(1),
	rows: z.array(
		z.object({
			row: z.number().int().min(2),
			...(Object.fromEntries(IMPORT_COLUMNS.map((column) => [column, z.string()])) as Record<(typeof IMPORT_COLUMNS)[number], z.ZodString>),
		}),
	),
});

const RETRY_SECONDS = 30;
const DEAD_LETTER_RETRY_SECONDS = 600;

// The Worker's queue() handler, for both queues.
export async function consumeImports(batch: MessageBatch, env: Stores): Promise<void> {
	const deadLetter = batch.queue.endsWith("-dlq");
	for (const message of batch.messages) {
		const parsed = messageSchema.safeParse(message.body);
		if (!parsed.success) {
			// Not one of ours. Its content stays out of the log.
			console.error("an import message was not readable and was dropped", { queue: batch.queue, id: message.id });
			message.ack();
			continue;
		}
		try {
			if (deadLetter) await giveUp(env, parsed.data);
			else await importRows(env, parsed.data);
			// Each message is settled alone, so one that fails doesn't bring the others back.
			message.ack();
		} catch (error) {
			logDbError(deadLetter ? "recording lost import rows failed" : "an import message failed", parsed.data.envelope, error);
			message.retry({ delaySeconds: deadLetter ? DEAD_LETTER_RETRY_SECONDS : RETRY_SECONDS * message.attempts });
		}
	}
}

async function importRows(env: Stores, { envelope, importId, rows }: ImportMessage): Promise<void> {
	// The user may have been removed or demoted since the import began, so their membership and role
	// are read again for every message, right before its rows are written.
	const member = await loadTenant(env, envelope);
	if (!member.ok || member.tenant.role !== "admin") {
		await stopImport(
			env,
			{ envelope, importId },
			member.ok
				? "The user who started this import is no longer an admin of the company."
				: "The user who started this import is no longer a member of the company.",
		);
		return;
	}
	const { tenant } = member;
	await forTenant(tenantDatabase(env, tenant), async (db) => {
		if (!(await isRunning(db, { envelope, importId }))) return;
		await saveRows(db, tenant.orgId, tenant.userId, importId, await openRows(db, tenant.orgId, importId, rows));
	});
}

// The dead-letter queue: these rows ran out of tries. Without this the import would never finish.
// It saves no order, only writes down that the rows failed, so it needs no check of the user's role.
async function giveUp(env: Stores, { envelope, importId, rows }: ImportMessage): Promise<void> {
	await inCompany(env, envelope.orgId, async (db) => {
		if (!(await isRunning(db, { envelope, importId }))) return;
		const lost = await openRows(db, envelope.orgId, importId, rows);
		await saveFailures(db, envelope.orgId, importId, lost.map(({ row }) => ({ row, reason: "The server could not save it after several tries. It can be sent again in a new file." })));
	});
}

async function stopImport(env: Stores, { envelope, importId }: Pick<ImportMessage, "envelope" | "importId">, reason: string): Promise<void> {
	await inCompany(env, envelope.orgId, (db) =>
		db.query(
			`UPDATE imports SET status = 'refused', stopped_reason = $4
			 WHERE org_id = $1 AND import_id = $2 AND created_by = $3 AND status = 'running'`,
			[envelope.orgId, importId, envelope.userId, reason],
		),
	);
}

// For writing down what happened to an import when there may be no member to act for.
async function inCompany<T>(env: Stores, orgId: string, work: (db: Client) => Promise<T>): Promise<T> {
	return forTenant(tenantDatabase(env, { orgId, database: await companyDatabase(env, orgId) }), work);
}

// Does this import belong to the company and the user in the envelope, and is it still running?
// FOR SHARE: nobody can stop the import until this transaction is over.
async function isRunning(db: Client, { envelope, importId }: Pick<ImportMessage, "envelope" | "importId">): Promise<boolean> {
	const { rows } = await db.query<{ status: string }>(
		"SELECT status FROM imports WHERE org_id = $1 AND import_id = $2 AND created_by = $3 FOR SHARE",
		[envelope.orgId, importId, envelope.userId],
	);
	if (!rows[0]) console.error("an import message names an import that is not its company's", { orgId: envelope.orgId, userId: envelope.userId });
	return rows[0]?.status === "running";
}

// The rows nothing has happened to yet. The lock is the one create_order takes for order numbers:
// of two copies of a message, the second waits here and then sees what the first one saved.
async function openRows(db: Client, orgId: string, importId: string, rows: ImportRow[]): Promise<ImportRow[]> {
	await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 6))", [`order-number:${orgId}`]);
	const { rows: settled } = await db.query<{ row_no: number }>(
		`SELECT import_row AS row_no FROM orders WHERE org_id = $1 AND import_id = $2
		 UNION ALL SELECT row_no FROM import_failures WHERE org_id = $1 AND import_id = $2`,
		[orgId, importId],
	);
	const done = new Set(settled.map((s) => s.row_no));
	return rows.filter(({ row }) => !done.has(row));
}

// ------------------------------------------------------------------- the rows

interface GoodRow {
	row: number;
	date: string;
	customerId: string;
	productId: string;
	quantity: number;
	price: string; // kept as text: Postgres reads money exactly, JavaScript doesn't
}

// What can be said about a row without the database. Returns the reason if it is wrong.
// The reasons don't repeat the value, so equal mistakes can be counted together.
function textProblem(row: ImportRow): string | undefined {
	if (!z.iso.date().safeParse(row.order_date).success) return "order_date is not a real date written as YYYY-MM-DD.";
	if (row.order_date < "1990-01-01") return "order_date is before 1990.";
	if (!/^\d{1,9}$/.test(row.quantity) || Number(row.quantity) < 1 || Number(row.quantity) > MAX_QUANTITY) {
		return `quantity is not a whole number from 1 to ${MAX_QUANTITY}.`;
	}
	if (!/^\d{1,8}(\.\d{1,2})?$/.test(row.unit_price)) return "unit_price is not a plain number such as 1450 or 1450.50.";
	return undefined;
}

async function saveRows(db: Client, orgId: string, userId: string, importId: string, rows: ImportRow[]): Promise<void> {
	if (rows.length === 0) return;
	const lower = (values: string[]) => [...new Set(values.map((value) => value.toLowerCase()))];
	// One question for all customers and one for all products, not one per row.
	const { rows: customers } = await db.query<{ id: string; key: string }>(
		"SELECT customer_id AS id, lower(email) AS key FROM customers WHERE org_id = $1 AND lower(email) = ANY($2)",
		[orgId, lower(rows.map((r) => r.customer_email))],
	);
	const { rows: products } = await db.query<{ id: string; key: string }>(
		"SELECT product_id AS id, lower(name) AS key FROM products WHERE org_id = $1 AND lower(name) = ANY($2)",
		[orgId, lower(rows.map((r) => r.product))],
	);
	const { rows: clock } = await db.query<{ today: string }>("SELECT (now() AT TIME ZONE 'Asia/Karachi')::date::text AS today");
	const today = clock[0]!.today;

	const good: GoodRow[] = [];
	const bad: { row: number; reason: string }[] = [];
	for (const row of rows) {
		const customer = customers.filter((c) => c.key === row.customer_email.toLowerCase());
		const product = products.filter((p) => p.key === row.product.toLowerCase());
		const reason =
			textProblem(row) ??
			(row.order_date > today ? "order_date is in the future." : undefined) ??
			(customer.length === 0 ? "No customer of this company has this customer_email." : undefined) ??
			(product.length === 0 ? "No product of this company has this exact name." : undefined) ??
			// Names that differ only in capitals. Guessing could book it on the wrong one.
			(customer.length > 1 || product.length > 1 ? "More than one customer or product matches." : undefined);
		if (reason) bad.push({ row: row.row, reason });
		else {
			good.push({ row: row.row, date: row.order_date, customerId: customer[0]!.id, productId: product[0]!.id, quantity: Number(row.quantity), price: row.unit_price });
		}
	}
	await saveOrders(db, orgId, userId, importId, good);
	await saveFailures(db, orgId, importId, bad);
}

// Every row is an order with one line. The numbers go on from the company's highest SO-number;
// openRows holds the lock that keeps anyone else from taking the same ones.
async function saveOrders(db: Client, orgId: string, userId: string, importId: string, rows: GoodRow[]): Promise<void> {
	if (rows.length === 0) return;
	const { rowCount } = await db.query(
		`WITH input AS (
		   SELECT * FROM unnest($4::int[], $5::date[], $6::bigint[], $7::bigint[], $8::int[], $9::numeric[]) WITH ORDINALITY
		     AS t (import_row, order_date, customer_id, product_id, quantity, unit_price, position)
		 ), last AS (
		   SELECT coalesce(max(substring(order_no FROM '^SO-([0-9]{1,15})$')::bigint), 1000) AS number FROM orders WHERE org_id = $1
		 ), saved AS (
		   INSERT INTO orders (org_id, order_no, customer_id, order_date, created_by, import_id, import_row)
		   SELECT $1, 'SO-' || (last.number + input.position), input.customer_id, input.order_date, $2, $3, input.import_row
		   FROM input, last
		   RETURNING order_id, import_row
		 )
		 INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
		 SELECT $1, saved.order_id, input.product_id, input.quantity, input.unit_price
		 FROM saved JOIN input USING (import_row)`,
		[
			orgId, userId, importId,
			rows.map((r) => r.row), rows.map((r) => r.date), rows.map((r) => r.customerId),
			rows.map((r) => r.productId), rows.map((r) => r.quantity), rows.map((r) => r.price),
		],
	);
	// Throwing undoes the whole message, so an order can't be left without its line.
	if (rowCount !== rows.length) throw new Error("not every imported order was saved");
}

async function saveFailures(db: Client, orgId: string, importId: string, failures: { row: number; reason: string }[]): Promise<void> {
	if (failures.length === 0) return;
	await db.query(
		`INSERT INTO import_failures (org_id, import_id, row_no, reason)
		 SELECT $1, $2, failure.row_no, failure.reason FROM unnest($3::int[], $4::text[]) AS failure (row_no, reason)`,
		[orgId, importId, failures.map((f) => f.row), failures.map((f) => f.reason)],
	);
}
