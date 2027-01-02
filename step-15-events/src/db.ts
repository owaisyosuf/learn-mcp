// The one door from the Worker to Neon Postgres, through Hyperdrive.
//
// pg (node-postgres) is the driver Cloudflare recommends with Hyperdrive. A Worker must not keep a connection open between requests
// (nothing lives in memory between requests), so each call opens its own Client,
// runs its queries and closes it, like a phone call: dial, ask, hang up.
// With Hyperdrive that call is short: it only reaches Hyperdrive, near the Worker, which
// already has open lines to Neon and lends one for the length of a transaction.
import { Client } from "pg";

// Neon's connection strings say sslmode=require. pg already treats that as the
// strictest mode (verify-full: encrypted, and the server's certificate checked) and
// warns about it, so we ask for verify-full by name. Same safety, no warning.
export function strictSsl(connectionString: string): string {
	const url = new URL(connectionString);
	if (url.searchParams.get("sslmode") === "require") url.searchParams.set("sslmode", "verify-full");
	return url.toString();
}

// Opens a connection with NO company set. For the scripts and tests only: as
// sales_connector it sees no rows at all. Tools use forTenant, below.
export async function withDb<T>(
	connectionString: string,
	work: (client: Client) => Promise<T>,
): Promise<T> {
	if (!connectionString) {
		throw new Error("No database connection string. Check the HYPERDRIVE binding, or .dev.vars locally.");
	}
	const client = new Client({ connectionString: strictSsl(connectionString) });
	// Without a listener, a dropped connection becomes an unhandled error that can
	// crash the request. With one, it is logged and the query in progress fails normally.
	client.on("error", (error) => console.error("Neon connection error:", error.message));
	await client.connect();
	try {
		return await work(client);
	} finally {
		await client.end();
	}
}

// Runs the work in one transaction that belongs to one company. set_config(..., true)
// lasts until the transaction ends, so the company can't stay behind on a pooled
// connection that Hyperdrive gives to somebody else next. A plain SET would.
export async function inTenant<T>(
	client: Client,
	orgId: string,
	work: (client: Client) => Promise<T>,
): Promise<T> {
	await client.query("BEGIN");
	try {
		// As a parameter, so whatever is in orgId is only ever a value, never SQL.
		await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
		const result = await work(client);
		await client.query("COMMIT");
		return result;
	} catch (error) {
		await client.query("ROLLBACK").catch(() => {}); // the connection itself may be gone
		throw error;
	}
}

// Which database, and which company in it. orgId comes from the tenant context
// (src/tenant.ts), never from a tool's input.
export interface TenantDatabase {
	connectionString: string;
	orgId: string;
}

// THE way a tool reaches the database: row-level security (migration 0007) then shows
// it one company's rows, and all its writes are saved together or not at all.
export function forTenant<T>(ctx: TenantDatabase, work: (client: Client) => Promise<T>): Promise<T> {
	return withDb(ctx.connectionString, (client) => inTenant(client, ctx.orgId, work));
}

// Logs what went wrong without anyone's data. A Postgres error's message and detail can
// hold a row's values ("Key (email)=(ali@...) already exists"), so they are left out.
// It does say which company and user it was for, so one company's trouble can be found.
export function logDbError(where: string, tenant: { orgId: string; userId: string }, error: unknown): void {
	const e = error as { name?: string; code?: string; table?: string; constraint?: string };
	console.error(where, { orgId: tenant.orgId, userId: tenant.userId, name: e?.name, code: e?.code, table: e?.table, constraint: e?.constraint });
}
