-- 0002: FIRST NORMAL FORM (1NF)
--
-- The rule: every cell holds ONE value, and there are no repeating groups.
--
-- What breaks it in staging.flat_sales: four rows hold two products in one cell,
-- for example product_name = 'Black Tea 500g, Sugar 1kg', unit_price = '690, 165',
-- quantity = '4, 7'. You can't add up the quantity column, or find every sale of
-- sugar with "product_name = 'Sugar 1kg'", while that is true.
--
-- The fix: split each such row into one row per product, and give every column a
-- real type (a number for the price and the quantity, not text).
--
-- First, the spreadsheet is owned by a company like every other business row: it
-- was imported for Stockroom's demo company, 'demo-stockroom'. The company becomes
-- part of the key, so another company's copy can reuse the same row numbers.

ALTER TABLE staging.flat_sales ADD COLUMN org_id text NOT NULL DEFAULT 'demo-stockroom';
ALTER TABLE staging.flat_sales ALTER COLUMN org_id DROP DEFAULT;
ALTER TABLE staging.flat_sales DROP CONSTRAINT flat_sales_pkey;
ALTER TABLE staging.flat_sales ADD PRIMARY KEY (org_id, row_no);

CREATE TABLE staging.sales_1nf (
	org_id         text          NOT NULL,
	order_no       text          NOT NULL,
	order_date     date          NOT NULL,
	customer_name  text          NOT NULL,
	customer_email text          NOT NULL,
	customer_city  text          NOT NULL,
	product_name   text          NOT NULL,  -- now always exactly one product
	category       text          NOT NULL,
	unit_price     numeric(10,2) NOT NULL,  -- now a number
	quantity       integer       NOT NULL,  -- now a number
	-- One order line = one product in one order (of one company).
	PRIMARY KEY (org_id, order_no, product_name)
);

-- unnest() walks the four comma-separated lists side by side, so the first product
-- gets the first price and the first quantity, and so on. A cell with one value
-- gives one row, unchanged.
INSERT INTO staging.sales_1nf
SELECT
	f.org_id, f.order_no, f.order_date, f.customer_name, f.customer_email, f.customer_city,
	trim(item.product), trim(item.category), trim(item.price)::numeric, trim(item.qty)::integer
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
	string_to_array(f.product_name, ','),
	string_to_array(f.category, ','),
	string_to_array(f.unit_price, ','),
	string_to_array(f.quantity, ',')
) AS item(product, category, price, qty);
