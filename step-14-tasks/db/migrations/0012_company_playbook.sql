-- 0012: COMPANY PLAYBOOK. How each company sells: its monthly target, its product terms and
-- the steps an order needs before it is confirmed. The server turns this row into the
-- company-playbook skill (src/playbook.ts), so it is kept as plain data, never as a skill's text.
--
-- A company with no row has no playbook, and is offered no such skill.

CREATE TABLE company_playbook (
	org_id               text PRIMARY KEY,
	monthly_sales_target numeric(14, 2) CHECK (monthly_sales_target >= 0), -- NULL means not set
	-- Short lines, in the order the company wrote them. The tool's limits are tighter to read
	-- (src/playbook.ts); these are the last line of defence.
	product_terms        text[] NOT NULL DEFAULT '{}'
		CHECK (cardinality(product_terms) <= 10 AND length(array_to_string(product_terms, '')) <= 2000),
	sign_off_steps       text[] NOT NULL DEFAULT '{}'
		CHECK (cardinality(sign_off_steps) <= 10 AND length(array_to_string(sign_off_steps, '')) <= 2000),
	updated_by           text NOT NULL,
	updated_at           timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbook FORCE  ROW LEVEL SECURITY;
CREATE POLICY own_company ON company_playbook
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- No DELETE: a playbook is emptied through the tool, never removed.
GRANT SELECT, INSERT, UPDATE ON company_playbook TO sales_connector;
REVOKE TRUNCATE ON company_playbook FROM CURRENT_USER, PUBLIC;
