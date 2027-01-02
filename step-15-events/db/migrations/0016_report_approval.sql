-- 0016: APPROVAL. A finished report is now published only after an admin approves it.
--
-- running               the Workflow is working on it
-- waiting_for_approval  the report is ready, and only admins see it
-- published             an admin approved it, and the whole company sees it
-- refused               the starter or the approver lost the right to it
-- expired               no admin approved it in time
-- failed                it ran out of tries

ALTER TABLE sales_reports
	ADD COLUMN approved_by  text,
	ADD COLUMN published_at timestamptz,
	DROP CONSTRAINT sales_reports_status,
	DROP CONSTRAINT sales_reports_report,
	DROP CONSTRAINT sales_reports_reason;

ALTER TABLE sales_reports
	ADD CONSTRAINT sales_reports_status CHECK (status IN ('running', 'waiting_for_approval', 'published', 'refused', 'expired', 'failed')),
	-- A run that was refused or expired keeps its report here, but no tool shows it.
	ADD CONSTRAINT sales_reports_report CHECK (
		CASE WHEN status = 'running' THEN report IS NULL
		     WHEN status IN ('waiting_for_approval', 'published') THEN report IS NOT NULL
		     ELSE true END),
	ADD CONSTRAINT sales_reports_reason CHECK ((status IN ('refused', 'expired', 'failed')) = (stopped_reason IS NOT NULL)),
	ADD CONSTRAINT sales_reports_approval CHECK (
		(status = 'published') = (approved_by IS NOT NULL) AND (status = 'published') = (published_at IS NOT NULL));

-- Still one at a time for each year, and a report that waits for approval counts too.
DROP INDEX sales_reports_one_running;
CREATE UNIQUE INDEX sales_reports_one_open ON sales_reports (org_id, report_year) WHERE status IN ('running', 'waiting_for_approval');
