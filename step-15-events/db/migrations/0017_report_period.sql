-- 0017: REPORT PERIOD. A report no longer has to be one calendar year: generate_sales_report takes a
-- first and a last month. start_sales_report still asks for a year, which is January to December.
--
-- Text like 2026-07, not dates: a month has no day and no time zone, and as text it still compares
-- and sorts correctly.
ALTER TABLE sales_reports
	ADD COLUMN from_month text CHECK (from_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
	ADD COLUMN to_month   text CHECK (to_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$');

UPDATE sales_reports SET
	from_month = report_year || '-01',
	to_month   = report_year || '-12',
	-- The saved report names its period too, so old reports can still be read.
	report = (report - 'year') || jsonb_build_object('from_month', report_year || '-01', 'to_month', report_year || '-12');

ALTER TABLE sales_reports
	ALTER COLUMN from_month SET NOT NULL,
	ALTER COLUMN to_month SET NOT NULL,
	ADD CONSTRAINT sales_reports_period CHECK (from_month <= to_month);

-- Still one at a time, now for each period.
DROP INDEX sales_reports_one_open;
CREATE UNIQUE INDEX sales_reports_one_open ON sales_reports (org_id, from_month, to_month) WHERE status IN ('running', 'waiting_for_approval');

ALTER TABLE sales_reports DROP COLUMN report_year;
