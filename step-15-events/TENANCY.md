# TENANCY.md: how this server keeps companies apart

One deployment of the Stockroom server serves many companies (tenants). This file records how their data is kept apart, why, and how we prove it.

**Status:** everything below is built and tested.

## 1. The three ways

Sources: [Neon: multitenancy](https://neon.com/docs/guides/multitenancy), and book lessons [19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/) and [18.12](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/).

| | Shared tables + row-level security | A schema per company | A database (Neon project) per company |
| --- | --- | --- | --- |
| **Everyday picture** | Flats in one building, each with a lock | A floor each in one building | A house of your own |
| **Isolation** | The database adds the company filter to every query, even one that forgot it | Depends on the connection pointing at the right schema | Strongest: the rows are not in the same database. Depends on opening the right connection |
| **Cost per extra company** | A few rows | A full set of tables | A project, with its own compute that sleeps when unused |
| **Migrations** | Run once | Run once per company | Run once per company |
| **Noisy neighbours** | One company's heavy queries can slow the others | The same: one shared compute | None at the database: each has its own compute |
| **Backups and restore** | Restoring one company means picking its rows out | Possible per schema, by hand | Each company is restored alone, without touching the others |
| **Compliance** | One region and one database for all, which some contracts forbid | The same | Its own region and its own database |
| **Limits that bite** | Very large tables | Thousands of schemas strain the database's catalog | Connections, projects on the plan, and a script that must reach every database |

## 2. The decision

- **Shared tier (the default): shared tables with row-level security.** Stockroom signs many small distributors. A new one costs a few rows, and a migration runs once.
- **Enterprise tier: a Neon database of its own**, for a reason that can be written in a contract: separate storage, a region, its own restore, or a size that would slow the others. Stockroom's large retailer asked for this.
- **Not used: a schema per company.** It has the migration work of separate databases without their isolation, and Neon doesn't generally recommend it for SaaS.

Neon's guide prefers a project per customer for everyone. We don't follow it for the small companies: every migration would then run once per customer, and each would need its own Hyperdrive config. The tools don't know which tier they use, so moving a company later changes no tool.

Row-level security stays on in the dedicated database as well. If the router ever sent the wrong company there, that company would see no rows.

## 3. The rules

1. The company comes only from the verified token. The user picks it when they connect, and a token speaks for one company for its whole life. To work in another company, they reconnect.
2. Membership and role are read from D1 on **every** request, never from the token. A removed member or a demoted admin loses access on the next call.
3. Membership decides which company's data a call may touch. The role decides what the call may do there.
4. No tool takes a company or user ID as input.
5. Everything stored or sent carries the company in its name or its envelope.
6. Work that runs later checks membership and role again before it changes anything.

## 4. Every place that touches company data

| Place | How it gets the company | Status |
| --- | --- | --- |
| The guard in front of `/mcp` (`src/index.ts`) | `resolveTenant` turns the token into the tenant context, once per request | Built |
| `describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary`, `create_order` | The tenant context, through one door: `forTenant` sets the company for one transaction, and every query names it as well | Built |
| `list_company_members` (D1, where there is no row-level security) | `WHERE organizationId = ` the tenant context's company, for admins only | Built |
| `list_orders` cursor | It holds only a date and an order ID, no company. A copied cursor still runs inside the caller's own company, so it can't show another's rows | Built |
| Error logs | `logDbError` names the company and the user, and leaves out row values and tokens | Built |
| The screens, `ui://stockroom/...` (`src/widgets.ts`) | They hold no company data: every company gets the same file. The data comes only from the tool's result | Built |
| The "Next page" button in the orders table | It calls `list_orders` through the AI app as the signed-in user. The screen holds no token and names no company, so the guard and `forTenant` check it like any other call | Built |
| The order form (`open_order_form`) | Its lists hold only the caller's own customers and products, read through `forTenant`. A name from another company is reported as not found | Built |
| The "Save order" button in the form | It calls `create_order` as the signed-in user, who gets the same checks as in the chat: another company's customer or product is refused, and prices come from the database | Built |
| Prompts | There are none in this server now. A new one is built from the same tenant context | Nothing to do |
| `search_sales_policy`, `find_products` | `forTenant`, and every query names the company too. Passages and embeddings are ordinary rows under the same row-level security, so another company's nearest rule is never a candidate | Built |
| The vector index on passages (0011) | It covers all companies, so the filter runs after it. `hnsw.iterative_scan`, set on the server's role, makes it keep looking until it has enough of this company's rows. Without it, a small company beside a big one got no answer at all | Built |
| `add_policy_document` | The tenant context's company, for admins only. It replaces only that company's document of the same name | Built |
| Workers AI, which makes the embeddings | It gets the text of the question or the rule, and no company or user ID. It keeps nothing | Built |
| Which Neon database is used | `src/router.ts`, from the company's line in the `tenants` table | Built |
| Company settings: `get_company_settings`, `update_company_settings` | The row is in the company's own database, through `forTenant`. The copy in Workers KV is under `tenantKey(ctx, "settings")`, which gives `org:<orgId>:settings` | Built |
| The shared skill, `monthly-sales-review` (`src/skills.ts`) | It holds no company data: every company gets the same text. Its numbers come only from tool calls, which check the company each time | Built |
| The `company-playbook` skill, and `update_company_playbook` | Built for each request from the company's own row in Neon, through `forTenant`. Every company's playbook has the same address, which names no company, so there is no other one to guess. Only admins can change it | Built |
| Copies of skill lists and skill texts | Every answer to `skills/list`, `skills/get` and `resources/read` for a skill says `cacheScope: "private"` and `ttlMs: 0`, so no shared cache may hand it to another company | Built |
| `invite_member`, `remove_member` (D1) | The tenant context's company, for admins only | Built |
| `list_my_companies` (D1) | `WHERE userId = ` the tenant context's user: their own companies only | Built |
| The pages `/choose-company`, `/consent` and `/invitations` | The signed-in person's memberships, or invitations to their verified email | Built |
| The user's draft order: `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft` (`src/user-state.ts`) | A Durable Object per user per company, named `org:<orgId>:user:<userId>` by `tenantObjectName(ctx)`. No tool takes that name or any ID. `submit_draft` saves through `forTenant`, like `create_order` | Built |
| The rate limit on the thirteen tools that write | Counted in the same object, so one user's calls never use up another's. The counts hold times only, no data | Built |
| `bulk_import_orders` (`src/imports.ts`) | The tenant context's company, for admins only. The import is written through `forTenant`, under row-level security, and no input names a company, a user or an import | Built |
| The queue `learn-mcp-step-15-order-imports` | One queue for all companies, so every message carries the `TenantEnvelope`. For every message the consumer (`src/import-consumer.ts`) reads the user's membership and role again, and checks that the import belongs to that company and user. If the user is no longer an admin there, the import is refused, with a reason. Orders are written through `forTenant` | Built |
| The events outbox (`events` table, `src/events.ts`) | Written in the same `forTenant` transaction as the order, under row-level security. The server may add events and note that they were sent, and can't change or delete them | Built |
| `list_recent_events` | The tenant context's company, through `forTenant`. Any member may read it: it holds nothing that `list_orders` and `get_sales_summary` don't show a member | Built |
| The queue `learn-mcp-step-15-events` | One queue for all companies. A message holds the `TenantEnvelope` and the event's ID, and no order data: the payload stays in the company's own database | Built |
| Who gets an event (`src/event-consumer.ts`) | Only the current members of the company in the envelope are asked, from D1. The event is read through `forTenant` in that company, so a message with another company's event ID finds nothing. Right before each delivery the subscriber's membership is read again: someone who was removed gets nothing, and their subscriptions are deleted. The role doesn't matter, because every member may see these events | Built |
| Event subscriptions: `events/subscribe`, `events/unsubscribe` (`src/event-protocol.ts`) | Kept in the user's own Durable Object, `org:<orgId>:user:<userId>`. The subscription ID is made from the verified company and user, and no request can name one. The address and its secret are never logged, and are deleted when the subscription ends, after 24 hours at most | Built |
| `events/poll` | `forTenant`. The bookmark holds only a position, no company, so a copied one still opens the caller's own company | Built |
| The address events are sent to (`src/webhooks.ts`) | Chosen by the user, so checked before every send: https, a public host, only public IP addresses, no redirects. It must answer a challenge first | Built |
| The hourly check for stuck events | One queue message per company, under a service identity. It can only put events on the queue that are already saved | Built |
| Its dead-letter queue | It saves no order. It only writes rows down as failed, in the company named by the envelope, and only for an import that company and user own | Built |
| `get_import_status` | `forTenant`, and only imports the signed-in user started. Somebody else's ID gives the same answer as one that doesn't exist | Built |
| `start_sales_report`, `get_report_status` (`src/reports.ts`) | `forTenant`, under row-level security. The line in `sales_reports` is written in the caller's company before the Workflow starts. The run ID is looked up there first, so another company's ID gives the same answer as one that doesn't exist. Everyone in a company may see its published reports. Before that, only its admins may | Built |
| `generate_sales_report`, `tasks/get`, `tasks/update` and `tasks/cancel` (`src/tasks.ts`) | The task ID is the run ID. Every request about a task first looks the run up in the caller's company through `forTenant`, and goes on only for the user who started it. Anybody else, in this company or another, gets the same "Task not found" as for an ID that doesn't exist | Built |
| The user's yes to a report of more than a year | The event carries the answering user's envelope. Before the report is made, the Workflow checks that the answer came from the company and user who started the run, and reads that user's membership again. If either is wrong, the run is cancelled, with a reason | Built |
| `approve_report` (`src/reports.ts`) | Only for admins, checked on every call. The run is looked up in the caller's company first, so nobody can send an approval to another company's run. The event carries the approver's envelope, and right before publishing the Workflow reads both memberships again: the approver must still be an admin and the starter still a member, or the run ends as refused | Built |
| The Workflow `generate_sales_report` (`src/report-workflow.ts`) | One Workflow for all companies, so each run carries the `TenantEnvelope`. Before every database step it reads the user's membership again and checks that the run belongs to that company and user. It reads and saves through `forTenant`, in the company's own database | Built |
| What Cloudflare keeps of a run | The result of each step, which holds customer names and sales, for 3 days. Outputs are marked sensitive, so they are redacted in the events Cloudflare sends out. Only people who can open our Cloudflare account could reach them. No tool returns them: the tools read Neon | Built |

The envelope holds the company, user and request ID, and no role or tier on purpose. They can change before the work runs, so the handler calls `loadTenant` again.

### How the router works

1. The guard reads the company's line in `tenants` (in the shared database) once per request, and puts the tier and the database's binding name in the tenant context. A company with no line is on the shared tier.
2. `tenantDatabase` turns the binding name into a connection. Only names it knows are accepted, and there is no fallback.
3. The tool gets a transaction that already belongs to its company. No tool names a tier or a database, and a test checks that.

The line is not cached. With an old copy, a company that just moved could still save orders in the database it left. The price is one more short query on every request, and if the shared database is down, enterprise companies can't be served either.

A tier is changed only from the builder's computer (`npm run db:tier`), and the script refuses to move a company that would leave data behind. `npm run db:migrate:all` applies the same numbered migrations to every database in `db/databases.ts` and ends with an error if one is missed. The dedicated database also holds the fictional `demo-stockroom` rows, because it gets the same migrations; row-level security hides them.

### Choosing a company

Someone in one company is never asked. Someone in several picks one each time they connect an app, and the page that says "Allow" names the company. The choice is kept in their browser session, so the server checks it against their memberships before it puts it in a token: a company they were removed from doesn't count.

### Settings and their copy

Neon has the real settings and KV has a copy for speed. A change is saved first, and then the copy is deleted. KV can take up to a minute to show a deletion in other parts of the world, so somebody far away may see the old settings for that long. If deleting ever fails, the copy ends by itself after 5 minutes. Nothing that decides who may see what is ever cached.

### The playbook: an admin's text in everybody's AI

- An admin's words reach the AI of everyone in the company, so they are kept as plain data and quoted under a heading that says so. Line breaks, tags and backticks are refused, so a line can't pass for a part of the skill itself.
- The skill's name and description are the same for every company. AI apps show those before anyone approves the skill, so no admin's text is in them.
- **The limit:** quoting helps a model but can't force it. The lock is that every tool checks the company and the role itself, so a line like "remove this member" gives nobody a right they don't have.
- Any change gives the skill a new digest, which is how an AI app knows to ask for approval again.

### Members, and a limit

- The tools write through Better Auth's organization adapter, because its own endpoints expect a browser session. Each tool checks the admin role itself, and that role was read from D1 for this request.
- An admin can't remove themself, so a company keeps its admin. Removing someone also cancels an invitation that is waiting for them.
- **The limit: this server sends no email.** So it can't check by itself that an address belongs to the person who typed it. An invitation can only be accepted by a signed-in person whose email is the invited one **and is marked verified**, and until then the page doesn't even say whether one is waiting. In this step the person who runs the server marks an email verified by hand, after checking it. A real product needs a verification email or single sign-on.
- Accepting changes nothing for apps that are already connected. The person connects again to choose the new company.

## 5. Proof

| Attempt | Must happen | Test | Result |
| --- | --- | --- | --- |
| A removed member uses their old token | 403 on the next call | `test/auth.test.ts` | Pass |
| A demoted admin calls an admin tool with the same token | Refused, 403 | `test/auth.test.ts` | Pass |
| A tool argument names another company | Ignored: only the caller's company answers | `test/auth.test.ts` | Pass |
| Any tool offers a company or user input | None does | `test/auth.test.ts` | Pass |
| A token claims `role: admin` for a member | The role in D1 wins | `test/tenant.test.ts` | Pass |
| A KV key is forged with a `:` | It can't match another key | `test/tenant.test.ts` | Pass |
| A shared and an enterprise company call the same tool | Each gets its own rows, and neither has a row in the other's database | `test/tenancy/isolation.test.ts` | Pass |
| A company is sent to the wrong database | It sees no rows there | `test/tenancy/isolation.test.ts` | Pass |
| The `tenants` table names a database the server doesn't know | Refused, never sent to the shared one | `test/tenancy/isolation.test.ts` | Pass |
| The server tries to change a company's tier | Permission denied | `test/connector.test.ts` | Pass |
| Every table and tool, as company A looking for company B's rows | Nothing of B's | `test/data-matrix.test.ts` | Pass |
| Every read tool, shared to dedicated and back | Only the caller's company | `test/tenancy/isolation.test.ts` | Pass |
| Guessed customer, product and email of the other company | "Not found", as for one that doesn't exist | `test/tenancy/isolation.test.ts`, `test/tenancy/members.test.ts` | Pass |
| A page cursor copied from the other company | The caller's own orders | `test/tenancy/isolation.test.ts` | Pass |
| A query with no `WHERE`, in both databases | One company's rows | `test/tenancy/isolation.test.ts` | Pass |
| Resources and prompts | The resource list has only the screens, the same files for both companies. No prompts | `test/tenancy/isolation.test.ts` | Pass |
| The order form | Shows no other company's names, can't be prefilled with them, and can't save an order for another company's customer | `test/widgets.test.ts` | Pass |
| The table turns the page with another company's bookmark | The caller's own orders | `test/widgets.test.ts` | Pass |
| The company playbook through `skills/list`, `skills/get` and `resources/read`, shared to dedicated and back | Only the caller's own | `test/tenancy/isolation.test.ts` | Pass |
| A playbook address with another company's ID in it | Not found | `test/tenancy/isolation.test.ts` | Pass |
| An order to the AI hidden in a playbook line | It stays one quoted line, and isn't in the skill's name or description | `test/skills.test.ts` | Pass |
| A shared cache keeps a skill answer | Every answer says private | `test/skills.test.ts` | Pass |
| The same user ID in two companies, and two users in one | Each has their own Durable Object | `test/drafts.test.ts` | Pass |
| A user names another user in a draft tool's call | Ignored: only the caller's own draft answers | `test/drafts.test.ts` | Pass |
| One user reaches the rate limit | Another user, and the same person in another company, can still write | `test/limits.test.ts` | Pass |
| KV copies of two companies' settings | Each under its own key | `test/tenancy/isolation.test.ts` | Pass |
| Choosing a company one doesn't belong to | Refused, 403 | `test/tenancy/isolation.test.ts` | Pass |
| A person in both companies, removed from one | That token stops at once, the other works | `test/tenancy/isolation.test.ts` | Pass |
| An invitation used by another person, or with an unverified email | Refused, 403 | `test/tenancy/members.test.ts` | Pass |
| Two companies ask the same policy question, one on each tier | Each gets its own rule, with its own line | `test/tenancy/isolation.test.ts` | Pass |
| A policy search without row-level security, when another company's rule fits perfectly | Nothing of the other company's | `test/query-check.test.ts` | Pass |
| A member calls each admin tool | Refused, 403 | `test/tenancy/members.test.ts` | Pass |
| An event in one company, with a subscriber in two | Only that company's subscriber gets it, also when a queue message mixes the two up | `test/event-delivery.test.ts` | Pass |
| A polling bookmark copied from the other company | The caller's own events | `test/event-delivery.test.ts` | Pass |
| Two companies give the same address | Two subscriptions, each confirmed, and one can't stop the other's | `test/event-delivery.test.ts` | Pass |
| A subscriber is removed, or demoted, while an event is on its way | Removed: nothing is sent and the subscription is deleted. Demoted: still a member, so still sent | `test/event-delivery.test.ts` | Pass |
| An address inside a private network, by number, by name or by redirect | Nothing is sent | `test/webhooks.test.ts` | Pass |
