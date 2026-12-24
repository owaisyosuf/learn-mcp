# Step 07 notes: Multi-tenancy

Live server: https://learn-mcp-step-07.owais-piaic.workers.dev/mcp
Route: On my own
Hours: TODO

The design, the rules and the proof table are in [TENANCY.md](TENANCY.md). These notes are about building and testing it.

## Setup

- Sign-in: a new D1 database, `learn-mcp-step-07-auth`. Settings copies: a new KV namespace, `learn-mcp-step-07-settings`.
- Shared companies: branches `step-07`, `step-07-dev` and `step-07-test` in the Neon project `learn-mcp`.
- The enterprise company: a Neon project of its own, `learn-mcp-enterprise`, with branches `step-07` and `step-07-test`.
- One Hyperdrive config for each live database, both logging in as `sales_connector`, both with query caching off (checked with `cf hyperdrive get`).

## How a request finds its data

1. The token says who the user is and which company they chose when they connected.
2. The server reads the membership and role from D1, and the company's tier from the `tenants` table. Both are read on every request.
3. The router opens the right database, and every query runs in a transaction that belongs to that one company.

The tools don't know which database they use.

## The new tools

| Tool | Who may use it |
| --- | --- |
| `list_my_companies`, `get_company_settings` | everyone in the company |
| `update_company_settings`, `invite_member`, `remove_member` | admins only |

- No tool changes the company. To work in another one, the user connects again and picks it.
- The server sends no email, so an invitation works only for a signed-in person whose email is marked verified. For this test I had my own second address marked by hand in D1.
- The currency setting is a label. It converts no amounts.

## What went wrong on the way

- I pasted the old project's connection strings on the enterprise lines, because the branches have the same names in both projects. It was noticed before anything ran, and `npm run db:migrate:all` now stops if two settings point to the same database.
- Four bugs were planted in the settings, member and company-choice code. The tests caught three. The fourth, an old browser session that still named a company the person was removed from, got past them. The test for a removed member now uses that same old session, and catches it.

## Which database did a query reach?

Count or look up the rows as the owner, in the Neon SQL editor of each project:

```sql
SELECT org_id, count(*) FROM orders GROUP BY org_id;
```

| | `learn-mcp`, branch `step-07` | `learn-mcp-enterprise`, branch `step-07` |
| --- | --- | --- |
| Ali's company (shared) | 77 orders | 0 |
| Hina's company (enterprise) | 0 | 77 orders, then `SO-1078` created from Claude |

The Hyperdrive page of each config in the Cloudflare dashboard also shows its own query metrics.

## Client tests

Two accounts: Ali, admin of a shared-tier company, and Hina, admin of an enterprise company. Both are mine.

| Client | Signed in as | Prompt | Result | Screenshot |
| --- | --- | --- | --- | --- |
| Claude | Hina | Which company, create an order, latest 3 orders | Hina's company, `SO-1078` created for 4,650 | `claude-hina.png` |
| Claude | Ali | Latest 3 orders, then `SO-1078` from Hina's company | `SO-1077` to `SO-1075`; Hina's order not found | `claude.png` |
| Browser | Hina, now also a member of Ali's company | Connect again | Asked which company, once, with no loop | `choose-company.png` |
| Claude | Hina in Ali's company (member) | Change the currency to USD | Not changed. Claude saw the member role and declined without calling the tool | `claude-member.png` |
| Claude | Hina in Hina's company (admin) | Change the currency to AED | Changed, in the enterprise database only | `claude-admin.png` |

Not done:

- ChatGPT: I skipped it in this step, so there is no `chatgpt.png`.
- A refusal by the live server itself: Claude declined before calling the tool. The server's 403 for members is covered by `test/tenancy/members.test.ts`.

## Reflection

- What I learned: the difference between a shared database and a separate database for a company.
- What was hard and how I got past it: how a company gets its own data, how that data stays hidden from others, and how roles work. I learned it with tables and examples.
- What I will learn next on my own: I will go through this step again in more detail, and do questions and answers on it with Claude.
