# Step 06 notes: Production data tools on Neon

Live server: https://learn-mcp-step-06.owais-piaic.workers.dev/mcp
Route: On my own
Hours: 1

## Setup

- Sign-in: a new D1 database, `learn-mcp-step-06-auth`.
- Business data: three Neon branches. `step-06` (from `step-05`) is this step's production branch. `step-06-dev` and `step-06-test` are made from it, for my computer and for `npm test`. Step 05's data is never touched.
- The deployed Worker reaches Neon through Hyperdrive (`learn-mcp-step-06`) and holds no database password.

## What pooling changes

Opening a Postgres connection takes several round trips (connect, encrypt, log in), and a Worker can't keep one open between requests, so before this step every call paid for a new one. Hyperdrive keeps a few connections to Neon open and lends one to a request for the length of a transaction. The Worker's own connection only goes as far as Hyperdrive. It also means many requests share a few database connections, so a busy day doesn't use them all up.

**Query caching is off.** Hyperdrive's cache recognises a query by its text and parameters. It doesn't see `app.tenant_id`, the company set for the transaction. A query that relies on that setting looks the same for every company, so the cache could hand one company's rows to another. Checked with `cf hyperdrive get`: `"caching": { "disabled": true }`.

## Two roles

| Role | Used by | Can | Can't |
| --- | --- | --- | --- |
| `neondb_owner` | migrations and the seed script, on my computer | change the schema | `TRUNCATE` (given up in 0007) |
| `sales_connector` | the Worker, through Hyperdrive | read and write rows in the five business tables, read the old spreadsheet | create, alter, drop or truncate tables, bypass row-level security |

`sales_connector` is made in SQL (migration 0005) with `NOBYPASSRLS`. A role made in the Neon console joins `neon_superuser` and gets `BYPASSRLS`. `test/connector.test.ts` reads `rolbypassrls` and tries each forbidden action.

`neondb_owner` does have `BYPASSRLS` on Neon, so `FORCE` alone doesn't stop it. What protects the data is that the server never logs in as the owner.

## The new tools

- `list_orders`: newest first, filters by date, customer and product, 20 orders a page. The cursor is a bookmark (date and ID of the last order), so an order added between two pages doesn't make the list skip or repeat one.
- `get_sales_summary`: orders, units and revenue by month, product or customer, plus an overall total that counts each order once.
- `create_order`: the order and its items are saved in one transaction. The database copies `list_price` into `unit_price`, so the model can't choose a price. `created_by` (migration 0006) records the signed-in user. A mistake gets an error that says what to fix and that nothing was saved.
  - Known limit: calling it twice makes two orders. The tool's description says so, and it is marked as not idempotent.

## Row-level security (migration 0007)

Every table the server can reach has row-level security enabled and forced, with one policy for all roles: `org_id = current_setting('app.tenant_id', true)`, as `USING` (what you can see) and `WITH CHECK` (what you can write). With no company set the setting is null or empty, so no row matches: it fails closed.

Every tool goes through `forTenant` (`src/db.ts`): open a transaction, `set_config('app.tenant_id', $1, true)` with the company from the verified token, run the queries, commit. `true` makes the setting end with the transaction, so it can't stay on a pooled connection for the next company.

Also closed: "not found" reads the same for a missing row and another company's row; there are no `SECURITY DEFINER` functions, owner's views or materialized views the server can reach; nobody can `TRUNCATE`; and logs record a database error's code, table and constraint, never its message, which can contain a row's values.

The work-checker reports "no FORCE ROW LEVEL SECURITY", because the migration writes it with two spaces (`FORCE  ROW LEVEL SECURITY`) to line up its columns. An applied migration must not be edited, so it stays. The first test in `test/data-matrix.test.ts` reads the real state from the database: enabled and forced on every table the server can reach.

### Which check catches which bug

I had three bugs planted on the test branch, one at a time, and then removed.

| Planted bug | Data matrix (`test/data-matrix.test.ts`) | Query check (`test/query-check.test.ts`) |
| --- | --- | --- |
| 1. The policy on `customers` got `WITH CHECK (true)` | **Caught.** Handing a customer to another company was no longer refused by row-level security | Not run: it checks queries, not policies |
| 2. `get_sales_summary` ran outside `forTenant` | **Caught.** No company was set, so the company couldn't see her own sales (790555 was missing) | Not run: it calls the queries directly, not through the tool |
| 3. The filter `o.org_id = $1` was removed from the order queries | **Missed**, all 7 tests passed. Row-level security still hid the other companies' rows | **Caught.** Run as the owner, who bypasses row-level security, an empty company got 12 months of other companies' sales |

Bug 3 is why both checks exist. The answer was still right, but only one guard was left, and nothing on the outside showed it.

## Deploy

- The Worker has two data bindings, `AUTH_DB` (D1) and `HYPERDRIVE`, and one secret, `BETTER_AUTH_SECRET`. It has no Neon connection string, so every order a client reads or creates goes through Hyperdrive. The Hyperdrive page in the Cloudflare dashboard shows its query metrics.
- Before the deploy, a check of the build files found my local connector connection string in the Worker's build config. `cloudflare.config.ts` now adds it only for local runs, and the deployed build was checked to hold no connection string.
- Without a token, `/mcp` answers 401.

## Client tests

I connected Claude and ChatGPT with the same account, so both work in the same company. That company was new, and so it was empty: the orders copied from step 05 belong to my step 05 company, which has another ID. I loaded the demo data into the new company with `npm run db:seed`.

| Client | Prompt | Result |
| --- | --- | --- |
| Claude | List my 5 latest orders, then the next page | SO-1077 to SO-1073, then SO-1072 to SO-1068: nothing skipped or repeated |
| Claude | Summarize sales by customer for 2026 | 77 orders, 924 units, 790,555 rupees, the same total as step 05 |
| Claude | Create an order for Bilal Store: 2 Basmati Rice 5kg, 3 Daal Chana 1kg | SO-1078, 4,270 rupees |
| ChatGPT | List my 5 latest orders, then the next page | SO-1078 (Claude's new order) to SO-1074, then SO-1073 to SO-1069 |
| ChatGPT | Summarize sales by customer for 2026 | 78 orders, 929 units, 794,825 rupees: 790,555 plus Claude's 4,270 |
| ChatGPT | Create an order for Ali Traders: 5 Daal Chana 1kg | SO-1079, 1,950 rupees |

Checked in Neon on the `step-06` branch: both orders are there once, with the right items, today's catalog prices and my user ID in `created_by`.

## Reflection

- What I learned: how Hyperdrive keeps connections to the database open and lends them to requests, and how row-level security locks each company's data inside the database.
- What was hard and how I got past it: understanding how Hyperdrive works. I asked Claude to explain it with an everyday example.
- What I will learn next on my own: the next steps of the bootcamp, starting with Step 07, multi-tenancy.
