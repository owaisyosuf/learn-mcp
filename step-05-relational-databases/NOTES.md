# Step 05 notes: Relational databases and normal forms with Neon

Live server: https://learn-mcp-step-05.owais-piaic.workers.dev/mcp
Route: On my own
Hours: 2

## Setup

- Sign-in stays in D1: a new database for this step, `learn-mcp-step-05-auth`.
- Business data is in Neon Postgres, project `learn-mcp`, with three branches made from `production`:
  - `step-05`: this step's own database, the one the deployed server uses.
  - `dev` (from `step-05`): where I try migrations and queries first.
  - `test` (from `step-05`): owned by the test run. `npm test` migrates it and runs the database tests against real Postgres, not a mock.
- The Worker connects with `pg` (node-postgres), one connection per request, closed at the end (`src/db.ts`). The connection string is a Worker secret (`DATABASE_URL`) and `.dev.vars` locally, never in git.
- Migrations are numbered SQL files in `db/migrations/`. `npm run db:migrate` applies the new ones in order and records each in `public.schema_migrations` with a checksum, so a file runs once, and editing an applied file is refused.
- The KV notes tools from steps 2 to 4 are gone. The server now answers sales questions.

## The flat spreadsheet and its anomalies (migration 0001)

`staging.flat_sales` is Stockroom's sales history as it arrived: 142 rows, one per order line, 77 orders in 2026. Every row repeats the customer's name, email and city and the product's name, category and price.

Queries on the `dev` branch showed all three anomalies:

- **Update anomaly.** Ali Traders moved from Lahore to Karachi in July, but only some rows were changed. After July the sheet shows Karachi on 5 orders and Lahore on 2. Desi Ghee 1kg has two categories, "Oil & Ghee" on 10 rows and "Cooking Oil" on 7.
- **Insert anomaly.** A new product, Daal Chana 1kg, can't be added until someone buys it: the insert fails with `null value in column "order_no"`, because each row is a sale.
- **Delete anomaly.** Bilal Store (Multan) has one row. Deleting that order also deletes the only record that Bilal Store exists. (I ran it in a transaction and rolled it back.)

## 1NF: one value per cell (migration 0002)

**Rule:** each cell holds one value, and there are no repeating groups.

**What broke it:** four rows had two products in one cell: `product_name = 'Black Tea 500g, Sugar 1kg'`, `unit_price = '690, 165'`, `quantity = '4, 7'`. Prices and quantities were text.

**Fix:** `staging.sales_1nf` splits each of those rows into one row per product (`unnest` over the lists), and the price and quantity become numbers. 142 rows become 146. The key is `(org_id, order_no, product_name)`. The spreadsheet itself now belongs to the demo company (`org_id = 'demo-stockroom'`).

## 2NF: every fact depends on the whole key (migration 0003)

**Rule:** with a key of several columns, every other column depends on the whole key, not part of it.

**What broke it:** in `sales_1nf`, with key `(org_id, order_no, product_name)`:

- `order_date` and the customer's name, email and city depend only on `order_no`.
- `category` depends only on `product_name`.
- Only `unit_price` and `quantity` depend on the whole key.

**Fix:** three tables: `staging.orders_2nf` (one row per order), `staging.products_2nf` (one row per product) and `staging.order_lines_2nf` (one row per product in an order). Two cleaning decisions are made once, here: "Oil & Ghee" becomes "Cooking Oil", the catalog's name for that category, and a product's catalog price is the price of its most recent sale.

## 3NF: no fact depends on a non-key column (migration 0004)

**Rule:** no column depends on another column that isn't the key, so each fact is stored once, in the table it describes.

**What broke it:**

- In `orders_2nf`, the customer's name and city depend on the customer's email, not on the order. That is exactly why Ali Traders had two cities: the city was copied onto every order.
- In `products_2nf`, the category name is a fact about the category, stored as text on every product.

**Fix:** the final tables, in the `public` schema:

- `customers`: one row per customer. Ali Traders is in Karachi, the city on their latest order, stored once.
- `categories`: one row per category, with one spelling per company (`UNIQUE (org_id, name)`).
- `products`, `orders`, `order_items`, pointing to the others by key.

Each anomaly is now gone:

- **Update:** a customer's city is in one row, so a move changes one row.
- **Insert:** Daal Chana 1kg (in a new Pulses category) exists in `products` with no sale.
- **Delete:** Bilal Store has its own row in `customers`. Deleting the customer while they have orders is refused by the foreign key, so order history can't be lost by accident.

Checks after the migration: 77 orders, 146 order lines, 10 customers, 11 products, 7 categories, and the total revenue of the normalized tables equals the split spreadsheet's (Rs 790,555).

## The copy kept on purpose

`order_items.unit_price` repeats a price, which looks like it breaks 3NF. It doesn't repeat `products.list_price`: it is the price on the day of the sale. Basmati Rice 5kg rose from 1450 to 1550 in September. Its catalog price is now 1550, while its order lines keep 1450 or 1550, so last year's invoices never change.

## Keys and constraints

- Every table has `org_id`, and the company is part of every key, for example `PRIMARY KEY (org_id, order_id)`.
- Every foreign key includes `org_id`, for example `FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)`, so no row can point at another company's row.
- `NOT NULL` on every column, `CHECK (quantity > 0)`, `CHECK (unit_price >= 0)`, `CHECK (list_price > 0)`, `UNIQUE (org_id, email)`, `UNIQUE (org_id, order_no)`, `UNIQUE (org_id, name)` on products and categories.
- A quantity of -3 is refused by the database itself, whatever code tries to write it.

## ER diagram

```mermaid
erDiagram
    customers ||--o{ orders : places
    orders ||--|{ order_items : contains
    products ||--o{ order_items : "sold as"
    categories ||--o{ products : groups

    customers {
        text org_id PK
        bigint customer_id PK
        text name
        text email "UNIQUE per company"
        text city
    }
    categories {
        text org_id PK
        bigint category_id PK
        text name "UNIQUE per company"
    }
    products {
        text org_id PK
        bigint product_id PK
        text name "UNIQUE per company"
        bigint category_id FK
        numeric list_price "today's price"
    }
    orders {
        text org_id PK
        bigint order_id PK
        text order_no "UNIQUE per company"
        bigint customer_id FK
        date order_date
    }
    order_items {
        text org_id PK
        bigint order_id PK
        bigint product_id PK
        integer quantity "CHECK > 0"
        numeric unit_price "price on the day of sale"
    }
```

## Demo data in my own company

The data belongs to the demo company `demo-stockroom`. `npm run db:seed -- <org ID>` copies it into another company (matching rows by name, email and order number, so each company gets its own IDs), so my signed-in account sees it.

## The read-only tools

Three tools read the sales data, each one only for the signed-in user's company (`org_id` from the verified token, never from the model):

- `describe_schema`: the five tables, what a row of each means, their columns, keys and rules, and how many rows my company has in each. No sample rows, so the answer stays small.
- `answer_business_question`: one of ten named questions (`monthly_revenue`, `top_products`, `top_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `repeat_customers`, `products_never_sold`, `slow_movers`, `price_changes`), with an optional year and row limit. Each name runs a fixed, parameterized query in `src/sales.ts`.
- `compare_designs`: runs one question (`customer_cities`, `category_names`, `product_names`, `total_revenue`) on the flat spreadsheet and on the normalized tables, and lists the differences.

The model never writes SQL: it can only pick a name from a list, and anything else is refused before a query runs. All four tools are marked `readOnlyHint: true`.

Tests (`test/sales.test.ts`) check the answers against an oracle, the same facts worked out from the 1NF copy of the spreadsheet with different SQL, and check tenant isolation: a second company with no data sees none of the first company's rows in any tool.

## Deploying

- `node scripts/migrate.ts STEP05_DATABASE_URL` applied migrations 0001 to 0004 to the `step-05` branch, a fresh branch, and they ran cleanly in order.
- `npm run db:migrate:remote` created the sign-in tables in the new D1 database.
- The first deploy of the new Worker set both secrets at once: `npx cf deploy --secrets-file .env.deploy` (a git-ignored file, deleted right after). `DATABASE_URL` points at the `step-05` branch.
- Checked live: `/mcp` without a token answers 401 and points to the sign-in server.
- After signing up, `node scripts/seed-company.ts <org ID> STEP05_DATABASE_URL` copied the demo data into my company.

## Testing in Claude and ChatGPT

Connected as `STEP-05-MCP` in both apps, signed in with the same account, so both see the same company. I asked five questions in each:

| Prompt | Tool used | Answer |
| --- | --- | --- |
| Explain how my sales database is designed | `describe_schema` | Five tables, their keys and row counts (10 customers, 7 categories, 11 products, 77 orders, 146 order items) |
| Top 3 customers in 2026 | `answer_business_question` (`top_customers`) | Noor Cash & Carry Rs 136,640, Ali Traders Rs 126,170, Quetta Kiryana Rs 109,860 |
| Monthly revenue for 2026 | `answer_business_question` (`monthly_revenue`) | 12 months, total Rs 790,555 from 77 orders, best month August |
| Products never sold | `answer_business_question` (`products_never_sold`) | Daal Chana 1kg (Pulses, Rs 390) |
| Why the old spreadsheet showed Ali Traders in two cities | `compare_designs` (`customer_cities`) | The update anomaly: the city was copied onto every row and only some rows changed; the database stores Karachi once |

Both apps gave the same numbers, and I checked the top 3 customers against the spreadsheet itself (grouped by email in the 1NF copy): they match.

One thing I noticed: when explaining the schema, ChatGPT added its own example rows (tyre products, "ABC Traders") that are not in my data. `describe_schema` returns no sample rows on purpose, so the model made up examples to illustrate. The real counts it showed were correct. Claude used only what the tool returned.

Screenshots: `claude.png` and `chatgpt.png` (the ChatGPT one joins several screenshots of the same chat).

At first ChatGPT was signed up with a misspelled email (without the dot), which made a second, separate account and company. I reconnected ChatGPT with the right email. It showed again that each company only sees its own data.

## Reflection

- What I learned: how to connect my MCP server to a SQL database (Neon Postgres), turn messy spreadsheet data into a clean, normalized design, and get answers to business questions from it.
- What was hard and how I got past it: turning the messy data into clean tables. I got past it by going one normal form at a time (1NF, then 2NF, then 3NF) and checking the data after each migration.
- What I will learn next on my own: go through this step again in more detail, especially the normal forms and the SQL behind each tool.
