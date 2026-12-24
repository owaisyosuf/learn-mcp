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
