-- 0019: EVENTS, the outbox. When something happens in a company, a line is written here IN THE SAME
-- TRANSACTION as the change that caused it. So an order that is undone leaves no event behind, and a
-- saved order always has one, even if the server stops a moment later.
--
-- Sending comes after that (src/events.ts): a line whose published_at is empty still has to go out.

CREATE TABLE events (
	org_id       text   NOT NULL,
	-- 1, 2, 3... in each company: "what came after number 7?". Only create_order's transaction writes
	-- here, and it holds the company's order-number lock until it is saved, so a lower number can never
	-- appear after a higher one.
	position     bigint NOT NULL CHECK (position > 0),
	-- What a receiver remembers, to know a second copy when it sees one.
	event_id     text   NOT NULL DEFAULT 'evt_' || gen_random_uuid(),
	name         text   NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
	-- What the event is about, such as sales.threshold_reached:2027-01:500000. It can happen only once.
	happened_once text  NOT NULL CHECK (length(happened_once) BETWEEN 1 AND 200),
	data         jsonb  NOT NULL,
	-- The user whose action caused it (sub in the verified token). It is never sent to anyone.
	caused_by    text   NOT NULL,
	occurred_at  timestamptz NOT NULL DEFAULT now(),
	published_at timestamptz,
	PRIMARY KEY (org_id, position),
	UNIQUE (org_id, event_id),
	UNIQUE (org_id, happened_once)
);

CREATE INDEX events_waiting ON events (org_id, position) WHERE published_at IS NULL;

ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE events FORCE  ROW LEVEL SECURITY;
CREATE POLICY own_company ON events
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- What happened can't be rewritten or deleted: the server may only note that it was sent.
GRANT SELECT, INSERT ON events TO sales_connector;
GRANT UPDATE (published_at) ON events TO sales_connector;
REVOKE TRUNCATE ON events FROM CURRENT_USER, PUBLIC;
