-- 0013: which draft an order came from.
--
-- submit_draft saves the draft's ID (made by the UserState Durable Object) with the order. If the
-- reply gets lost and the draft is submitted again, the ID is already here, and the server returns
-- the first order instead of making a second one. It is null for orders that had no draft.
ALTER TABLE orders ADD COLUMN draft_id text CHECK (length(draft_id) BETWEEN 1 AND 100);

-- The last line of defence: one order per draft, within a company.
CREATE UNIQUE INDEX orders_one_per_draft ON orders (org_id, draft_id) WHERE draft_id IS NOT NULL;
