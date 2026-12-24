-- 0008: THE TENANTS LIST. Which tier each company is on, and which database holds its rows.
--
--   shared      the company's rows are in the shared tables (binding HYPERDRIVE)
--   enterprise  the company has a Neon database of its own (its own Hyperdrive binding)
--
-- Only the list in the SHARED database is read: the tenant module looks there first, once per
-- request, because it can't know the right database before it has looked. A dedicated
-- database gets this table too, so every database has the same schema, but it stays empty.
--
-- A company that isn't on the list is on the shared tier, so a new sign-up needs no row.

CREATE TABLE tenants (
	org_id           text PRIMARY KEY,
	tier             text NOT NULL CHECK (tier IN ('shared', 'enterprise')),
	-- The NAME of a binding in cloudflare.config.ts. Never a connection string or password.
	database_binding text NOT NULL CHECK (database_binding ~ '^HYPERDRIVE(_[A-Z0-9]+)*$'),
	created_at       timestamptz NOT NULL DEFAULT now(),
	-- "shared" and the shared database always go together.
	CHECK ((tier = 'shared') = (database_binding = 'HYPERDRIVE'))
);

-- A dedicated database belongs to one company, never two.
CREATE UNIQUE INDEX tenants_one_company_per_database ON tenants (database_binding)
	WHERE tier = 'enterprise';

-- As on every table: a company can see its own line and nobody else's.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE  ROW LEVEL SECURITY;
CREATE POLICY own_company ON tenants
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The server only reads it. Tiers are changed from your computer (npm run db:tier), so no
-- tool, and nothing a model sends, can move a company to another database.
GRANT SELECT ON tenants TO sales_connector;
REVOKE TRUNCATE ON tenants FROM CURRENT_USER, PUBLIC;
