-- 0018: CONFIRMATION AND CANCELLING. A report of more than a year is made only after the user who asked
-- for it confirms its size, and a run can be cancelled while it works.
--
-- needs_confirmation  the run waits for that user's yes, and no order was read yet
-- cancelled           the user cancelled it, said no, gave no answer in time, or left the company
-- The other statuses are explained in 0016.

ALTER TABLE sales_reports
	-- How many orders the user is asked about. Null for a run that needed no question.
	ADD COLUMN orders_to_confirm integer CHECK (orders_to_confirm > 0),
	DROP CONSTRAINT sales_reports_status,
	DROP CONSTRAINT sales_reports_report,
	DROP CONSTRAINT sales_reports_reason;

ALTER TABLE sales_reports
	ADD CONSTRAINT sales_reports_status CHECK (
		status IN ('needs_confirmation', 'running', 'waiting_for_approval', 'published', 'refused', 'expired', 'failed', 'cancelled')),
	-- Only a run whose report isn't made yet can be cancelled, so a cancelled one has none.
	ADD CONSTRAINT sales_reports_report CHECK (
		CASE WHEN status IN ('needs_confirmation', 'running', 'cancelled') THEN report IS NULL
		     WHEN status IN ('waiting_for_approval', 'published') THEN report IS NOT NULL
		     ELSE true END),
	ADD CONSTRAINT sales_reports_reason CHECK ((status IN ('refused', 'expired', 'failed', 'cancelled')) = (stopped_reason IS NOT NULL)),
	ADD CONSTRAINT sales_reports_confirmation CHECK (status <> 'needs_confirmation' OR orders_to_confirm IS NOT NULL);

-- Still one at a time for each period, and a run that waits for a yes counts too.
DROP INDEX sales_reports_one_open;
CREATE UNIQUE INDEX sales_reports_one_open ON sales_reports (org_id, from_month, to_month)
	WHERE status IN ('needs_confirmation', 'running', 'waiting_for_approval');
