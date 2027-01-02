# Step 14 notes: Long-running work with MCP Tasks

Live server: https://learn-mcp-step-14.owaisworkersdev.workers.dev/mcp
Route: On my own
Hours: 1

## What I built and how to run it

The sales report from Step 13 is now also an MCP task. An app that supports tasks gets a ticket (a task ID) at once, asks for the progress with it, and gets the finished report. An app without tasks gets an ordinary answer with a run ID.

| Tool or method | What it does |
| --- | --- |
| `generate_sales_report` | Starts a report for any months, from `from_month` to `to_month`. It answers with a task, or with a run ID |
| `tasks/get` | Shows the status and the current step, and at the end the report |
| `tasks/update` | Brings the user's answer to a question |
| `tasks/cancel` | Stops the Workflow. Nothing is saved |
| `get_report_status` | The way to ask for apps without tasks |
| `approve_report` | Publishes the finished report. Admins only, as in Step 13 |

```
npm test                         run the tests
npm run db:migrate:all -- live   bring the live databases up to date
npm run preview:widgets          look at the widgets with sample data
npm run deploy                   build and deploy
```

The tasks are in `src/tasks.ts`, the Workflow in `src/report-workflow.ts`, the reports in `src/reports.ts`, the widget in `widgets/task-status/`, and the table changes in migrations 0017 and 0018.

## How it works

- **The Workflow does the work, and the task shows it.** The task ID is the Workflow's run ID. The status is kept in Neon.
- **The task is completed when the report is saved.** Publishing is a separate decision of an admin.
- **More than 12 months needs a yes first.** The task waits in `input_required`. With a no, or without an answer in one hour, it is cancelled with a reason.
- **Only the user who started a task can use its ID,** in the same company. Everybody else gets "Task not found."
- **Checked again at run time.** The Workflow checks that the user is still a member before each database step, also after the yes.
- **The TaskStatus widget** asks for the status every 5 seconds and then shows the report.

## Client support

Checked on 2 January 2027.

- **Client matrix:** the [support matrix](https://modelcontextprotocol.io/extensions/client-matrix) marks Tasks for no chat app, so not for Claude and not for ChatGPT. The matrix says that it may be out of date. Some news pages say that Claude supports Tasks.
- **What I saw in Claude:** it waited a little and then called `get_report_status` itself. So it seems to have used the run ID, not the ticket. The refused 18-month report (see Client tests) fits this: the server asks its question only in an app that supports both tasks and forms. I didn't record what Claude sends to the server.
- **What I saw in ChatGPT:** the report's status came from `get_report_status` too.

The server therefore works in both apps through the fallback. The ticket, the progress, the question and the cancel are proved with the official Tasks client library and in the tests, not in a chat app.

## Proof

242 tests pass. For this step they include:

- **Tenant isolation:** a task ID from another company, or from a colleague, is refused by `tasks/get`, `tasks/update` and `tasks/cancel`.
- **Authority at run time:** a user says yes and is removed before the Workflow goes on. The task is cancelled and nothing is made.
- A cancel in the middle, a cancel while the task waits for an answer, and a question that nobody answers.
- An app without tasks never gets a ticket.

## Client tests

Tested on 2 January 2027 with two accounts, both mine: Ali, in a shared-tier company, in Claude, and Hina, in an enterprise company with its own database, in ChatGPT.

| | Ali in Claude | Hina in ChatGPT |
| --- | --- | --- |
| January to June 2026 | 369,990 PKR, 37 orders | 369,990 PKR, 37 orders |
| January to December 2026 | 790,555 PKR, 77 orders | Not tested |
| Time to make it | About 7 seconds | About 14 seconds |
| Screenshot | `claude.png` | `chatgpt.png` |

The totals are the same because both companies have the same demo orders. Both live databases were checked afterwards: each report is only in its own company's database.

**More than 12 months, in Claude:** I asked for July 2025 to December 2026. The server refused it, because it can ask for the yes only in an app that supports both tasks and forms. Nothing was saved. Claude explained this and offered two shorter reports instead (`claude-long-report.png`).

## Practice

Not done yet.

## Reflection

- What I learned: how a task works.
- What was hard, and how I got past it: it was not difficult.
- What I will learn next on my own: the next step of the bootcamp.
