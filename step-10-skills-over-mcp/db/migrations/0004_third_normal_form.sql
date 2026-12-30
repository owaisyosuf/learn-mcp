-- 0004: THIRD NORMAL FORM (3NF): the final design the tools read.
--
-- The rule: no column depends on another column that is not the key. Each fact is
-- stored once, in the table it describes.
--
-- What breaks it in the 2NF tables:
--   staging.orders_2nf: customer_name and customer_city depend on customer_email
--     (the customer), not on order_no. That is why Ali Traders shows Lahore on some
--     orders and Karachi on others: the city is copied onto every order.
--   staging.products_2nf: the category's name is a fact about the category. Stored
--     as text on each product, two spellings of one category can exist.
--
-- The fix: customers and categories get their own tables, and the others point to
-- them by key. The final tables live in the public schema:
--
--   categories ─< products ─< order_items >─ orders >─ customers
--
-- Every row is owned by a company (org_id, the company from step 4), and the
-- company is part of every key. Each foreign key includes org_id too, so a row can
-- only ever point at a row of the same company (book lesson 19.7).
--
-- A copy kept on purpose: order_items.unit_price. It looks like it repeats
-- products.list_price, but it is a different fact: the price on the day of the
-- sale. Basmati rose from 1450 to 1550 in September; the old invoices must still
-- say 1450.

CREATE TABLE categories (
	org_id      text   NOT NULL,
	category_id bigint GENERATED ALWAYS AS IDENTITY,
	name        text   NOT NULL CHECK (length(trim(name)) > 0),
	PRIMARY KEY (org_id, category_id),
	UNIQUE (org_id, name)  -- one spelling per category, per company
);

CREATE TABLE customers (
	org_id      text   NOT NULL,
	customer_id bigint GENERATED ALWAYS AS IDENTITY,
	name        text   NOT NULL CHECK (length(trim(name)) > 0),
	email       text   NOT NULL CHECK (email LIKE '%_@_%'),
	city        text   NOT NULL,  -- stored once: moving changes one row
	PRIMARY KEY (org_id, customer_id),
	UNIQUE (org_id, email)
);

CREATE TABLE products (
	org_id      text          NOT NULL,
	product_id  bigint        GENERATED ALWAYS AS IDENTITY,
	name        text          NOT NULL CHECK (length(trim(name)) > 0),
	category_id bigint        NOT NULL,
	list_price  numeric(10,2) NOT NULL CHECK (list_price > 0),
	PRIMARY KEY (org_id, product_id),
	UNIQUE (org_id, name),
	FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
	org_id      text   NOT NULL,
	order_id    bigint GENERATED ALWAYS AS IDENTITY,
	order_no    text   NOT NULL,
	customer_id bigint NOT NULL,
	order_date  date   NOT NULL,
	PRIMARY KEY (org_id, order_id),
	UNIQUE (org_id, order_no),
	-- No ON DELETE CASCADE: deleting a customer who has orders is refused,
	-- so order history is never lost by accident.
	FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
	org_id     text          NOT NULL,
	order_id   bigint        NOT NULL,
	product_id bigint        NOT NULL,
	quantity   integer       NOT NULL CHECK (quantity > 0),
	unit_price numeric(10,2) NOT NULL CHECK (unit_price >= 0),  -- the copy kept on purpose
	PRIMARY KEY (org_id, order_id, product_id),
	FOREIGN KEY (org_id, order_id)   REFERENCES orders (org_id, order_id),
	FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- Postgres indexes primary keys by itself, but not foreign keys. These make
-- "orders of a customer" and "sales of a product" fast.
CREATE INDEX orders_customer_idx ON orders (org_id, customer_id);
CREATE INDEX order_items_product_idx ON order_items (org_id, product_id);

-- Move the data in, from the 2NF tables.

INSERT INTO categories (org_id, name)
SELECT DISTINCT org_id, category FROM staging.products_2nf
ORDER BY 1, 2;

-- A customer is identified by email. Name and city come from their latest order,
-- so Ali Traders lives in Karachi, the city on their most recent order.
INSERT INTO customers (org_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_email)
	org_id, customer_name, customer_email, customer_city
FROM staging.orders_2nf
ORDER BY org_id, customer_email, order_date DESC, order_no DESC;

INSERT INTO products (org_id, name, category_id, list_price)
SELECT p.org_id, p.product_name, c.category_id, p.list_price
FROM staging.products_2nf AS p
JOIN categories AS c ON c.org_id = p.org_id AND c.name = p.category
ORDER BY p.org_id, p.product_name;

INSERT INTO orders (org_id, order_no, customer_id, order_date)
SELECT o.org_id, o.order_no, c.customer_id, o.order_date
FROM staging.orders_2nf AS o
JOIN customers AS c ON c.org_id = o.org_id AND c.email = o.customer_email
ORDER BY o.org_id, o.order_no;

INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT l.org_id, o.order_id, p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_2nf AS l
JOIN orders   AS o ON o.org_id = l.org_id AND o.order_no = l.order_no
JOIN products AS p ON p.org_id = l.org_id AND p.name = l.product_name;

-- The insert anomaly, fixed: a new product can exist before anyone buys it.
INSERT INTO categories (org_id, name) VALUES ('demo-stockroom', 'Pulses');
INSERT INTO products (org_id, name, category_id, list_price)
SELECT 'demo-stockroom', 'Daal Chana 1kg', category_id, 390
FROM categories WHERE org_id = 'demo-stockroom' AND name = 'Pulses';
