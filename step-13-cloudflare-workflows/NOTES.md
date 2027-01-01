# Step 13 notes: Durable jobs with Cloudflare Workflows

Live server: https://learn-mcp-step-13.owaisworkersdev.workers.dev/mcp
Route: On my own
Hours: 1.5

## What I built and how to run it

The server can now make a yearly sales report in the background: totals by month, product and customer. The report is published to the company only after an admin approves it.

| Tool | What it does |
| --- | --- |
| `start_sales_report` | Starts the report for one year and returns a run ID at once. Any member |
| `get_report_status` | Shows the current step, why a run stopped, and a short summary. Before publishing, only admins see the summary |
| `approve_report` | Approves the report, so that it is published. Admins only |

```
prepare -> read orders (50 a page) -> compute totals -> save the report
        -> wait for approval (24 hours) -> publish the report
```

```
npm test                         run the tests
npm run db:migrate:all -- live   bring the live databases up to date
npm run deploy                   build and deploy
```

The Workflow is in `src/report-workflow.ts`, the sums and the tools' work in `src/reports.ts`, and the table in migrations 0015 and 0016.

## How it works

- **Each step's result is kept.** If the Worker stops in the middle, the steps that finished are not done again.
- **A failed step is tried again** after 10, 20, 40 and 80 seconds. After five tries the run is marked as failed, with a reason.
- **Every step is safe to do twice.** Reading and adding up change nothing. Saving writes the same report into the same row, and only while the run is still running. Publishing first looks whether the report is published already.
- **While the run waits for approval,** nothing of it is in memory and it uses no CPU. Cloudflare wakes it when the approval comes, or after 24 hours, when it is marked as expired.
- **The tenant envelope.** Every run carries the company, the user and the request ID. Each database step first checks that the user is still a member.
- **Checked again right before publishing.** The approver must still be an admin, and the user who started the report must still be a member. If not, the run ends as refused.

## Design decisions

- **The status is kept in Neon too,** because the free plan keeps a finished run for only 3 days.
- **One open report for each year.** Asking again gives the same run ID.
- **An admin may approve their own report,** because a small company may have only one admin.
- **Money is added up in whole cents,** so that the totals are exact.

## Watching the runs

```
npx cf workflows instances list --workflow-name learn-mcp-step-13-generate-sales-report
npx cf workflows instances get <run ID> --workflow-name learn-mcp-step-13-generate-sales-report
```

The second command shows every step with its start, its end and its tries.

## Proof

219 tests pass. They include a step that fails and is tried again, a step that never works, an admin made a member between the approval and publishing, a user removed in the middle, a report nobody approves, and another company trying to see or approve a run.

To check the tests, bugs were planted on purpose, such as no check of the approver's role before publishing. The tests caught all of them.

Not tested on the live server: a failing step, and a user who loses the right in the middle. Those were tested only in the tests. The approval tests once crashed on my computer, when the connections to Neon were closed. The cause isn't known, and it didn't happen again.

## Client tests

Tested on 1 January 2027 with two accounts, both mine: Ali, in a shared-tier company, in Claude, and Hina, in an enterprise company with its own database, in ChatGPT. Each report had 77 orders and a total of 790,555 PKR.

| | Ali in Claude | Hina in ChatGPT |
| --- | --- | --- |
| Result | Started, checked, approved, published | Started, checked, approved, published (second try, see below) |
| Screenshots | `claude.png` (start, status), `claude-approve.png` (approval) | `chatgpt.png` (status), `chatgpt-approve.png` (approval) |

The first approval in ChatGPT found a real problem. The report was published, but that took 4 seconds, and ChatGPT told me that the approval was not accepted. The status still said that it was waiting for approval. Now `approve_report` waits up to about 8 seconds for the result, and the status says that the approval was accepted. I made a new report in ChatGPT after the fix, and it said at once that the report was published.

Both live databases were checked afterwards. Each report is only in its own company's database.

## Practice

Skipped for now.

## Reflection

- What I learned: when you ask for a sales summary report, you get its ID first, and the work goes on in the backend.
- What was hard, and how I got past it: it was not very difficult.
- What I will learn next on my own: the next step of the bootcamp.
