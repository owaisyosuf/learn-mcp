-- 0007: ROW-LEVEL SECURITY. The database itself keeps each company's rows apart.
--
-- Until now one thing protected a company's data: every query says WHERE org_id = $1.
-- Forget it once, and a tool shows every company's rows. From here on Postgres adds the
-- same condition to every statement by itself, as a second guard behind the code.
--
-- How it knows the company: forTenant (src/db.ts) opens a transaction and sets
-- app.tenant_id to the company in the verified token, for that transaction only.
--
--   USING       which existing rows a statement can see, change or delete.
--   WITH CHECK  which rows it may write: nobody can write a row for another company.
--   true        in current_setting(..., true): "not set" gives null instead of an error.
--               org_id = null is never true, so with no company set there are no rows.
--               It fails closed.
--   ENABLE      switches the policies on.
--   FORCE       applies them to the table's owner too.
--
-- The policies name no role, so they are for every role, not only sales_connector.
--
-- One exception to know about: a role with BYPASSRLS skips all of this, and Neon gives
-- neondb_owner BYPASSRLS. That is why the server never logs in as the owner, and why
-- the owner's connection string never leaves your computer. The seed script sets the
-- company anyway, so it would also work as an owner without BYPASSRLS.

ALTER TABLE categories  ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories  FORCE  ROW LEVEL SECURITY;
CREATE POLICY own_company ON categories
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE customers   ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers   FORCE  ROW LEVEL SECURITY;
CREATE POLICY own_company ON customers
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE products    ENABLE ROW LEVEL SECURITY;
ALTER TABLE products    FORCE  ROW LEVEL SECURITY;
CREATE POLICY own_company ON products
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE orders      ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders      FORCE  ROW LEVEL SECURITY;
CREATE POLICY own_company ON orders
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE  ROW LEVEL SECURITY;
CREATE POLICY own_company ON order_items
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The old spreadsheet too, because compare_designs reads it.
ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE  ROW LEVEL SECURITY;
CREATE POLICY own_company ON staging.flat_sales
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- TRUNCATE empties a table without looking at any policy. sales_connector never had
-- it; now the owner gives it up as well, so a slip in a script can't wipe every company.
REVOKE TRUNCATE ON categories, customers, products, orders, order_items, staging.flat_sales
	FROM CURRENT_USER, PUBLIC;
