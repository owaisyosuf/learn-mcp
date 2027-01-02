// The tenant router: the ONE place that turns a tenant context into a database.
//
// Tools never import this and never see a tier. They get a transaction that already belongs
// to their company, in whichever database that company's rows live.
import type { Client } from "pg";
import { forTenant, type TenantDatabase } from "./db.ts";
import { companyDatabase, type TenantContext } from "./tenant.ts";

// The databases this Worker is connected to. The tenants table holds one of these names;
// a new dedicated database is added here, in cloudflare.config.ts and in db/databases.ts.
export const DATABASE_BINDINGS = ["HYPERDRIVE", "HYPERDRIVE_ENTERPRISE"] as const;
export type DatabaseBinding = (typeof DATABASE_BINDINGS)[number];
export type DatabaseEnv = Pick<Env, DatabaseBinding>;

export function tenantDatabase(env: DatabaseEnv, tenant: Pick<TenantContext, "orgId" | "database">): TenantDatabase {
	const binding = DATABASE_BINDINGS.find((name) => name === tenant.database);
	// Fail closed. Falling back to the shared database would answer "no orders" and save new
	// orders in the wrong place.
	if (!binding) throw new Error("This company's database is not connected to the server.");
	return { connectionString: env[binding].connectionString, orgId: tenant.orgId };
}

// For background work that writes down what became of it when there may be no member left to act
// for (src/import-consumer.ts, src/report-workflow.ts).
export async function inCompany<T>(env: DatabaseEnv, orgId: string, work: (db: Client) => Promise<T>): Promise<T> {
	return forTenant(tenantDatabase(env, { orgId, database: await companyDatabase(env, orgId) }), work);
}
