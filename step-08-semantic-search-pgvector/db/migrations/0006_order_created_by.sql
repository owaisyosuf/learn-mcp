-- 0006: who recorded the order.
--
-- create_order writes the signed-in user's ID here (sub in the verified token).
-- It is null for orders that came from the old spreadsheet: nobody signed in then.
-- There is no foreign key, because users live in the sign-in database (D1), not here.
ALTER TABLE orders ADD COLUMN created_by text;
