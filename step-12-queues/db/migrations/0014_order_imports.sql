-- 0014: ORDER IMPORTS. bulk_import_orders gives a CSV file to a queue and answers at once. These
-- tables remember the import while its rows are worked through in the background.
--
-- There are no "rows done" counters on purpose. A queue may deliver a message twice, and a counter
-- would then count its rows twice. Rows done = the orders that carry the import's ID; rows failed =
-- the lines in import_failures. Both have a key per row, so a repeat changes nothing.

CREATE TABLE imports (
	org_id     text NOT NULL,
	import_id  text NOT NULL CHECK (length(import_id) BETWEEN 1 AND 100),
	-- The user who started it (sub in the verified token). Their role is not kept: it can change
	-- before the work runs, so the consumer looks it up again.
	created_by text NOT NULL,
	-- running      the rows are on the queue, or already done
	-- refused      stopped part-way, for the reason in stopped_reason
	-- not_started  the queue didn't take the rows, so nothing was imported
	status     text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'refused', 'not_started')),
	stopped_reason text CHECK (length(stopped_reason) <= 500),
	total_rows integer NOT NULL CHECK (total_rows > 0),
	-- A fingerprint (SHA-256) of the rows. The file itself is not kept.
	rows_hash  text NOT NULL CHECK (rows_hash ~ '^[0-9a-f]{64}$'),
	created_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (org_id, import_id),
	CHECK ((status = 'running') = (stopped_reason IS NULL))
);

-- The same file sent twice is one import: an app that lost the answer and calls again must not
-- save every order twice. One that never started may be sent again.
CREATE UNIQUE INDEX imports_one_per_file ON imports (org_id, rows_hash) WHERE status <> 'not_started';

CREATE TABLE import_failures (
	org_id    text    NOT NULL,
	import_id text    NOT NULL,
	-- As the user sees it in a spreadsheet: the header is row 1, the first order is row 2.
	row_no    integer NOT NULL CHECK (row_no > 1),
	reason    text    NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
	PRIMARY KEY (org_id, import_id, row_no),
	FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id)
);

-- Which row of which import an order came from. Both null for orders that weren't imported.
ALTER TABLE orders
	ADD COLUMN import_id  text,
	ADD COLUMN import_row integer,
	ADD CONSTRAINT orders_import_both CHECK ((import_id IS NULL) = (import_row IS NULL)),
	ADD CONSTRAINT orders_import_fk FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id);

-- The last line of defence: one order per row of an import, however often its message arrives.
CREATE UNIQUE INDEX orders_one_per_import_row ON orders (org_id, import_id, import_row) WHERE import_id IS NOT NULL;

ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE  ROW LEVEL SECURITY;
CREATE POLICY own_company ON imports
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE import_failures ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_failures FORCE  ROW LEVEL SECURITY;
CREATE POLICY own_company ON import_failures
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- No DELETE: what was imported, and what failed, stays on record.
GRANT SELECT, INSERT, UPDATE ON imports TO sales_connector;
GRANT SELECT, INSERT ON import_failures TO sales_connector;
REVOKE TRUNCATE ON imports, import_failures FROM CURRENT_USER, PUBLIC;
