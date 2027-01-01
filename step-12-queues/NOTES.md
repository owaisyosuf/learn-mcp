# Step 12 notes: Background work with Cloudflare Queues

Live server: https://learn-mcp-step-12.owaisworkersdev.workers.dev/mcp
Route: On my own
Hours: 0.5

## What I built and how to run it

An admin can now import a CSV file of up to 500 past orders in one go. The tool answers at once with an import ID, and the orders are saved in the background.

| Tool | What it does |
| --- | --- |
| `bulk_import_orders` | Checks the file, puts its rows on a queue, 50 in each message, and returns an import ID. Admins only |
| `get_import_status` | Says how many rows are saved, failed and waiting, and why each failed row failed |

```
CSV -> bulk_import_orders -> queue -> consumer -> Neon
                               |
                               +-> dead-letter queue (after 3 retries) -> rows marked as failed
```

```
npm test                         run the tests
npm run db:migrate:all -- live   bring the live databases up to date
npm run deploy                   build and deploy
```

The CSV reader is in `src/csv.ts`, the producer in `src/imports.ts`, and the consumer in `src/import-consumer.ts`. `sample-orders.csv` is a file to try: 60 orders, 5 of them wrong on purpose.

## How it works

- **The tenant envelope.** Every message carries the company, the user and the request ID. It doesn't carry the role, because the role can change before the message is read.
- **Checked again before writing.** For every message, the consumer looks up the user's membership and role in the database. If the user was removed or is no longer an admin, the remaining rows are refused. Orders already saved stay.
- **The same message can arrive twice.** Each order keeps its import ID and row number, and the database allows that pair only once.
- **A bad row doesn't stop the good ones.** It is saved as a failure with its reason.
- **When the database is down,** the message is tried again after 30, 60 and 90 seconds. Then it goes to the dead-letter queue, whose consumer marks its rows as failed, so an import doesn't wait forever.

## Design decisions

- **The counts come from the saved rows,** not from a counter. A message that arrives twice would make a counter wrong.
- **The same file sent twice is one import.** If the app loses the answer and calls again, it gets the same import ID back.
- **Wrong rows are not corrected.** The server reports them, and the person decides.
- **The file must be small:** 500 rows and 100 KB, because it travels as text through the model.

## When clients support file uploads

Today the whole CSV passes through the model. With MCP's File Uploads extension (still a draft), `bulk_import_orders` would change like this:

1. The server gives the app a pre-signed upload address in Cloudflare R2, under a key that starts with `org:<orgId>:`. The company comes from the sign-in, never from the tool's input.
2. The app sends the file straight there, so it doesn't pass through the model.
3. The tool gets a reference to the file instead of its text, checks that it belongs to this company, and puts the rows on the queue in the same way.

The limit of 500 rows could then be higher. The file would still need a size limit, and it should be deleted after the import.

## Proof

199 tests pass. They include a user removed in the middle of an import, an admin made a member in the middle, a message with another company in its envelope, the same message delivered twice at once, and a message that ends in the dead-letter queue.

To check the tests, three bugs were planted: no check for rows already saved, no check for the admin role, and no check that the import belongs to the user in the envelope. The tests caught the last two. They missed the first, because the database still refused the second copy, so that test was made stricter and now catches it.

Not tested: the exact waiting times between retries, because the test tools don't record them. The dead-letter queue and a removal in the middle of an import were tested only in the tests, not on the live server.

## Client tests

Tested on 1 January 2027 with two accounts, both mine: Ali, in a shared-tier company, in Claude, and Hina, in an enterprise company with its own database, in ChatGPT. Both sent `sample-orders.csv`.

| | Ali in Claude | Hina in ChatGPT |
| --- | --- | --- |
| Result | 55 saved, 5 failed | 55 saved, 5 failed, 0 waiting |
| Failed rows | 10, 19, 28, 41, 55 | 10, 19, 28, 41, 55 |
| Screenshots | `claude.png` | `chatgpt.png` (start), `chatgpt-status.png` (status) |

Claude's first call failed: it sent a checksum of the file instead of its text. Its second call sent the text and worked.

Both live databases were checked afterwards. Each import is only in its own company's database, with 55 orders and 5 failures, and no row was saved twice. Both queues were empty.

## Practice

Skipped for now.

## Reflection

- What I learned: how to import many orders at once, and what happens when one of them fails: the good orders are still saved, and the failed one is listed with its reason.
- What was hard, and how I got past it: nothing was difficult in this step.
- What I will learn next on my own: the next step of the bootcamp.
