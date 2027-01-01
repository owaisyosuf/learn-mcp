-- 0015: SALES REPORTS. start_sales_report starts a Workflow and answers at once. This table remembers
-- the run while the Workflow works, and holds the report when it is done.
--
-- Cloudflare keeps a finished run for only 3 days on the free plan, so what must last is kept here.

CREATE TABLE sales_reports (
	org_id      text NOT NULL,
	-- Also the ID of the Workflow run, so there is one ID to remember.
	run_id      text NOT NULL CHECK (length(run_id) BETWEEN 1 AND 100),
	-- The user who started it (sub in the verified token). Their role is not kept: it can change.
	created_by  text NOT NULL,
	report_year integer NOT NULL CHECK (report_year BETWEEN 1990 AND 9999),
	-- running  the Workflow is working on it
	-- saved    the report is in the report column
	-- refused  the user who started it lost the right to it
	-- failed   it ran out of tries
	status      text NOT NULL DEFAULT 'running',
	-- The step the Workflow is in, or was in last. For people to read.
	current_step text NOT NULL DEFAULT 'waiting to start' CHECK (length(current_step) <= 100),
	stopped_reason text CHECK (length(stopped_reason) <= 500),
	report      jsonb,
	created_at  timestamptz NOT NULL DEFAULT now(),
	updated_at  timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (org_id, run_id),
	CONSTRAINT sales_reports_status CHECK (status IN ('running', 'saved', 'refused', 'failed')),
	CONSTRAINT sales_reports_report CHECK ((status = 'saved') = (report IS NOT NULL)),
	CONSTRAINT sales_reports_reason CHECK ((status IN ('refused', 'failed')) = (stopped_reason IS NOT NULL))
);

-- One report of a year at a time in each company. Asking again while it runs gives the same run.
CREATE UNIQUE INDEX sales_reports_one_running ON sales_reports (org_id, report_year) WHERE status = 'running';

ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE  ROW LEVEL SECURITY;
CREATE POLICY own_company ON sales_reports
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- No DELETE: which reports were made, and which failed, stays on record.
GRANT SELECT, INSERT, UPDATE ON sales_reports TO sales_connector;
REVOKE TRUNCATE ON sales_reports FROM CURRENT_USER, PUBLIC;
