-- 0005: TWO ROLES. The owner builds the database, the connector works in it.
--
--   neondb_owner     runs these migrations and the seed scripts, from your computer.
--   sales_connector  is the only role the Worker uses. It can read and write
--                    business rows, and nothing else.
--
-- Why in SQL and not in the Neon console: a role made in the console or the API joins
-- neon_superuser and gets BYPASSRLS, which skips every row-level security policy.
--
-- There is no password here, because this file is public. The role can't log in until
-- `npm run db:connector` gives it a password (NOLOGIN until then).

CREATE ROLE sales_connector WITH
	NOLOGIN
	NOSUPERUSER
	NOCREATEDB
	NOCREATEROLE
	NOREPLICATION
	NOBYPASSRLS;  -- row-level security always applies to it

-- USAGE lets it see what is in a schema. Without CREATE it can't add tables.
GRANT USAGE ON SCHEMA public, staging TO sales_connector;

-- The business tables: rows only. TRUNCATE is left out on purpose, because row-level
-- security doesn't apply to TRUNCATE. ALTER and DROP belong to the owner alone.
GRANT SELECT, INSERT, UPDATE, DELETE
	ON categories, customers, products, orders, order_items
	TO sales_connector;

-- The step 5 spreadsheet, which compare_designs reads. The server never writes it.
GRANT SELECT ON staging.flat_sales TO sales_connector;

-- Not granted: the other staging tables and schema_migrations. No tool needs them.
