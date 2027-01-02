// Bulk order imports. This file starts one: it reads the CSV, remembers the import in Neon and
// puts the rows on a queue. Nothing here writes an order: src/import-consumer.ts does that, later.
// The status that get_import_status shows is at the end.
import type { Client } from "pg";
import { z } from "zod";
import { CsvProblem, type CsvRow, parseCsv } from "./csv.ts";
import { type TenantContext, type TenantEnvelope, tenantEnvelope } from "./tenant.ts";

export const IMPORT_COLUMNS = ["order_date", "customer_email", "product", "quantity", "unit_price"] as const;
export type ImportColumn = (typeof IMPORT_COLUMNS)[number];

export const MAX_IMPORT_ROWS = 500;
export const ROWS_PER_MESSAGE = 50;
// The CSV passes through the model, and a message holds at most 128 KB, so the file stays small.
export const MAX_CSV_BYTES = 100_000;
const MAX_CELL = 200;

// One line of the CSV, still as text. The consumer checks what it says.
export type ImportRow = { row: number } & Record<ImportColumn, string>;

// What travels on the queue. The envelope says whose it is, and nothing about their role.
export interface ImportMessage {
	envelope: TenantEnvelope;
	importId: string;
	rows: ImportRow[];
}

interface RowFailure {
	row: number;
	reason: string;
}

export interface ReadRows {
	rows: ImportRow[];
	// Rows that can't be read at all. They are recorded at once and never reach the queue.
	unreadable: RowFailure[];
}

// CSV text -> rows. A wrong header or size refuses the whole file; a bad row only itself.
export function readImport(csv: string): ReadRows {
	if (new TextEncoder().encode(csv).length > MAX_CSV_BYTES) {
		throw new CsvProblem(`The CSV is larger than ${MAX_CSV_BYTES / 1000} KB. Split it into smaller files.`);
	}
	const [header, ...lines] = parseCsv(csv);
	const names = header?.cells.map((name) => name.toLowerCase()) ?? [];
	if (names.length !== IMPORT_COLUMNS.length || !IMPORT_COLUMNS.every((column) => names.includes(column))) {
		throw new CsvProblem(
			`The first line must name exactly these columns, in any order: ${IMPORT_COLUMNS.join(",")}. Ask the user which of their columns is which if it isn't clear.`,
		);
	}
	if (lines.length === 0) throw new CsvProblem("The CSV has a header but no orders under it.");
	if (lines.length > MAX_IMPORT_ROWS) {
		throw new CsvProblem(`The CSV has ${lines.length} orders and an import takes at most ${MAX_IMPORT_ROWS}. Split it into smaller files.`);
	}

	const result: ReadRows = { rows: [], unreadable: [] };
	for (const line of lines) {
		const reason = unreadable(line);
		if (reason) {
			result.unreadable.push({ row: line.row, reason });
			continue;
		}
		const cell = (column: ImportColumn) => line.cells[names.indexOf(column)]!;
		result.rows.push({
			row: line.row,
			order_date: cell("order_date"),
			customer_email: cell("customer_email"),
			product: cell("product"),
			quantity: cell("quantity"),
			unit_price: cell("unit_price"),
		});
	}
	return result;
}

function unreadable({ cells }: CsvRow): string | undefined {
	if (cells.length !== IMPORT_COLUMNS.length) {
		return `It has ${cells.length} columns instead of ${IMPORT_COLUMNS.length}. Put a value that contains a comma in "quotes".`;
	}
	if (cells.some((cell) => cell.length > MAX_CELL)) return `A value is longer than ${MAX_CELL} characters.`;
	// Postgres can't store some of these, and none belongs in an order.
	if (cells.some((cell) => /\p{Cc}/u.test(cell))) return "A value contains a line break or another control character.";
	return undefined;
}

// The same rows always give the same fingerprint, whatever the line ends or column order.
async function fingerprint(read: ReadRows): Promise<string> {
	const bytes = new TextEncoder().encode(JSON.stringify([read.rows, read.unreadable]));
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export interface StartedImport {
	import_id: string;
	total_rows: number;
	rows_queued: number;
	rows_failed: number;
	already_imported: boolean;
}

// The queue refused the rows. "stopped" says whether we could mark the import as never started.
export class QueueProblem extends Error {
	constructor(
		readonly importId: string,
		readonly stopped: boolean,
		cause: unknown,
	) {
		super("the rows could not be queued", { cause });
	}
}

type Transaction = <T>(work: (db: Client) => Promise<T>) => Promise<T>;

// The import is written down first and queued second. The other way round, the consumer could
// get rows of an import that doesn't exist yet.
export async function startImport(
	db: Transaction,
	queue: Pick<Queue<ImportMessage>, "sendBatch">,
	tenant: TenantContext,
	csv: string,
): Promise<StartedImport> {
	const read = readImport(csv);
	const total = read.rows.length + read.unreadable.length;
	const importId = crypto.randomUUID();
	const hash = await fingerprint(read);

	const earlier = await db(async (client) => {
		const { rowCount } = await client.query(
			`INSERT INTO imports (org_id, import_id, created_by, total_rows, rows_hash) VALUES ($1, $2, $3, $4, $5)
			 ON CONFLICT (org_id, rows_hash) WHERE status <> 'not_started' DO NOTHING`,
			[tenant.orgId, importId, tenant.userId, total, hash],
		);
		if (!rowCount) {
			const { rows } = await client.query<{ import_id: string }>(
				"SELECT import_id FROM imports WHERE org_id = $1 AND rows_hash = $2 AND status <> 'not_started'",
				[tenant.orgId, hash],
			);
			if (!rows[0]) throw new Error("the earlier import of this file was not found");
			return rows[0].import_id;
		}
		await client.query(
			`INSERT INTO import_failures (org_id, import_id, row_no, reason)
			 SELECT $1, $2, failure.row_no, failure.reason FROM unnest($3::int[], $4::text[]) AS failure (row_no, reason)`,
			[tenant.orgId, importId, read.unreadable.map((f) => f.row), read.unreadable.map((f) => f.reason)],
		);
		return undefined;
	});
	if (earlier) {
		return { import_id: earlier, total_rows: total, rows_queued: 0, rows_failed: 0, already_imported: true };
	}

	const envelope = tenantEnvelope(tenant);
	const messages: { body: ImportMessage }[] = [];
	for (let i = 0; i < read.rows.length; i += ROWS_PER_MESSAGE) {
		messages.push({ body: { envelope, importId, rows: read.rows.slice(i, i + ROWS_PER_MESSAGE) } });
	}
	if (messages.length > 0) {
		try {
			await queue.sendBatch(messages);
		} catch (error) {
			// Some rows may have got through before the error. The consumer skips an import that isn't
			// running, so after this none of them becomes an order, and the file can be sent again.
			const stopped = await db((client) =>
				client.query(
					"UPDATE imports SET status = 'not_started', stopped_reason = 'The rows could not be queued.' WHERE org_id = $1 AND import_id = $2",
					[tenant.orgId, importId],
				),
			).then(
				() => true,
				() => false,
			);
			throw new QueueProblem(importId, stopped, error);
		}
	}
	return { import_id: importId, total_rows: total, rows_queued: read.rows.length, rows_failed: read.unreadable.length, already_imported: false };
}

// ------------------------------------------------------------------- status

export const MAX_REASONS = 10;
export const MAX_ROW_NUMBERS = 10;

export const importStatusSchema = z.object({
	import_id: z.string(),
	// stalled: rows are still waiting after a day, when the queue no longer has them.
	status: z.enum(["running", "finished", "refused", "not_started", "stalled"]),
	finished: z.boolean(),
	total_rows: z.number().int(),
	rows_saved: z.number().int(),
	rows_failed: z.number().int(),
	rows_waiting: z.number().int(),
	stopped_reason: z.string().nullable(),
	// Grouped by reason, so 400 equal mistakes are one line.
	failures: z.array(z.object({ reason: z.string(), rows: z.number().int(), first_row_numbers: z.array(z.number().int()) })),
});
export type ImportStatus = z.infer<typeof importStatusSchema>;

// The user's own import: the one with this ID, or their latest. Undefined if there is none, and
// the same undefined if it is somebody else's.
export async function importStatus(db: Client, orgId: string, userId: string, importId: string | null): Promise<ImportStatus | undefined> {
	// Counted from the rows themselves in one question, so the numbers always fit together.
	const { rows } = await db.query<{
		import_id: string; status: "running" | "refused" | "not_started"; stopped_reason: string | null;
		total_rows: number; saved: number; failed: number; old: boolean;
	}>(
		`SELECT i.import_id, i.status, i.stopped_reason, i.total_rows, i.created_at < now() - interval '24 hours' AS old,
		        (SELECT count(*)::int FROM orders o WHERE o.org_id = $1 AND o.import_id = i.import_id) AS saved,
		        (SELECT count(*)::int FROM import_failures f WHERE f.org_id = $1 AND f.import_id = i.import_id) AS failed
		 FROM imports i
		 WHERE i.org_id = $1 AND i.created_by = $2 AND ($3::text IS NULL OR i.import_id = $3)
		 ORDER BY i.created_at DESC, i.import_id LIMIT 1`,
		[orgId, userId, importId],
	);
	const found = rows[0];
	if (!found) return undefined;
	const { rows: failures } = await db.query<ImportStatus["failures"][number]>(
		`SELECT reason, count(*)::int AS rows, (array_agg(row_no ORDER BY row_no))[1:${MAX_ROW_NUMBERS}] AS first_row_numbers
		 FROM import_failures WHERE org_id = $1 AND import_id = $2
		 GROUP BY reason ORDER BY count(*) DESC, min(row_no) LIMIT ${MAX_REASONS}`,
		[orgId, found.import_id],
	);
	const waiting = found.total_rows - found.saved - found.failed;
	const status = found.status !== "running" ? found.status : waiting === 0 ? "finished" : found.old ? "stalled" : "running";
	return {
		import_id: found.import_id,
		status,
		finished: status !== "running",
		total_rows: found.total_rows,
		rows_saved: found.saved,
		rows_failed: found.failed,
		rows_waiting: waiting,
		stopped_reason: found.stopped_reason,
		failures,
	};
}

const OUTCOME: Record<ImportStatus["status"], string> = {
	running: "is still running. Check again in a minute, not sooner.",
	finished: "is finished.",
	refused: "was stopped before it finished. The orders saved before that stay; the waiting rows will not be saved.",
	not_started: "never started. The same file can be sent again.",
	stalled: "stopped without finishing: some rows were never processed. Tell the user to ask for help with this import ID.",
};

export function importStatusAsText(s: ImportStatus): string {
	return [
		`Import ${s.import_id} ${OUTCOME[s.status]}`,
		...(s.stopped_reason ? [`Why: ${s.stopped_reason}`] : []),
		`Of ${s.total_rows} rows: ${s.rows_saved} saved, ${s.rows_failed} failed, ${s.rows_waiting} waiting.`,
		...s.failures.map(({ reason, rows, first_row_numbers }) => {
			const more = rows - first_row_numbers.length;
			return `- ${rows} failed: ${reason} Spreadsheet rows ${first_row_numbers.join(", ")}${more > 0 ? ` and ${more} more` : ""}.`;
		}),
		...(s.rows_failed ? ["To add the failed rows, the user fixes them and sends only those in a new file."] : []),
	].join("\n");
}
