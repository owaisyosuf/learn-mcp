-- 0009: COMPANY SETTINGS. One row per company, in the same database as its orders (so an
-- enterprise company's settings are in its own database too).
--
-- A company with no row uses the defaults below, so a new sign-up needs no row.

CREATE TABLE company_settings (
	org_id                  text PRIMARY KEY,
	-- The currency the company's amounts are in, as a 3-letter code. A label: it converts nothing.
	currency                text NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
	fiscal_year_start_month smallint NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
	-- An order of this total or more counts as a large sale. NULL means not set.
	sales_threshold         numeric(12, 2) CHECK (sales_threshold >= 0),
	updated_by              text NOT NULL,
	updated_at              timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE  ROW LEVEL SECURITY;
CREATE POLICY own_company ON company_settings
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- No DELETE: no tool removes settings.
GRANT SELECT, INSERT, UPDATE ON company_settings TO sales_connector;
REVOKE TRUNCATE ON company_settings FROM CURRENT_USER, PUBLIC;
