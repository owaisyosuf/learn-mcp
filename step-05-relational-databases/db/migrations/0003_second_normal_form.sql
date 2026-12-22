-- 0003: SECOND NORMAL FORM (2NF)
--
-- The rule: in a table whose key has several columns, every other column depends
-- on the WHOLE key, not on part of it.
--
-- What breaks it in staging.sales_1nf, key (org_id, order_no, product_name):
--   order_date, customer_name, customer_email, customer_city depend only on order_no
--     (every line of SO-1012 repeats the same date and customer);
--   category depends only on product_name
--     (every line of Desi Ghee repeats its category, and the copies disagree:
--      'Oil & Ghee' on some rows, 'Cooking Oil' on others).
--   Only unit_price and quantity depend on the whole key: this product in this order.
--
-- The fix: one table per thing the facts describe. Orders, products, and the lines
-- that join them.

-- Facts about an order: one row per order.
CREATE TABLE staging.orders_2nf (
	org_id         text NOT NULL,
	order_no       text NOT NULL,
	order_date     date NOT NULL,
	customer_name  text NOT NULL,
	customer_email text NOT NULL,
	customer_city  text NOT NULL,
	PRIMARY KEY (org_id, order_no)
);

INSERT INTO staging.orders_2nf
SELECT DISTINCT org_id, order_no, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf;

-- Facts about a product: one row per product.
CREATE TABLE staging.products_2nf (
	org_id       text          NOT NULL,
	product_name text          NOT NULL,
	category     text          NOT NULL,
	list_price   numeric(10,2) NOT NULL,  -- today's catalog price
	PRIMARY KEY (org_id, product_name)
);

-- Cleaning decisions, made once, here:
--   'Oil & Ghee' was typed by hand on some Desi Ghee rows; the catalog's name for
--   that category is 'Cooking Oil' (the same as Cooking Oil 1L), so we use that.
--   The catalog price is the price of the product's most recent sale.
INSERT INTO staging.products_2nf
SELECT DISTINCT ON (org_id, product_name)
	org_id,
	product_name,
	CASE WHEN category = 'Oil & Ghee' THEN 'Cooking Oil' ELSE category END,
	unit_price
FROM staging.sales_1nf
ORDER BY org_id, product_name, order_date DESC;

-- Facts about one product in one order: these depend on the whole key.
CREATE TABLE staging.order_lines_2nf (
	org_id       text          NOT NULL,
	order_no     text          NOT NULL,
	product_name text          NOT NULL,
	unit_price   numeric(10,2) NOT NULL,  -- the price on the day of the sale
	quantity     integer       NOT NULL,
	PRIMARY KEY (org_id, order_no, product_name)
);

INSERT INTO staging.order_lines_2nf
SELECT org_id, order_no, product_name, unit_price, quantity
FROM staging.sales_1nf;
