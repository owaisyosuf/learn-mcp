# Step 15 notes: Events

Live server: https://learn-mcp-step-15.owaisworkersdev.workers.dev/mcp
Route: On my own
Hours: 1.5
Defence video: not recorded yet

## What I built and how to run it

The sales server now tells people when something happens, so nobody has to ask again and again.

| Event | When | What it says |
| --- | --- | --- |
| `order.created` | `create_order` or `submit_draft` saved a new order | Order number, customer, total, currency |
| `sales.threshold_reached` | The month's sales reached the company's `monthly_sales_target` | Month, total, target, currency |

| Way to hear about it | For |
| --- | --- |
| `events/subscribe` and `events/unsubscribe` (webhook) | Apps that give an address. We send each event there, signed |
| `events/poll` | Apps that ask now and then whether there is anything new |
| `list_recent_events` (a tool) | Apps without the Events extension |

```
npm test                         run the tests
npm run db:migrate:all -- live   bring the live databases up to date
npm run deploy                   build and deploy
```

The events are in `src/events.ts`, the extension in `src/event-protocol.ts`, the sending in `src/event-consumer.ts` and `src/webhooks.ts`, the subscriptions in `src/user-state.ts`, and the table in migration 0019.

## How it works

1. The order and its event are saved in one transaction, in the `events` table (the outbox). If the order is undone, there is no event.
2. After the answer, the event's ID goes on a queue, so a slow receiver never holds up an order.
3. The consumer finds the company's current members who subscribed, and makes one message for each subscription.
4. Right before sending, it reads the user's membership again. A removed member gets nothing, and their subscriptions are deleted.
5. If a receiver is down, it is tried five times in all. Every hour, a check looks for events that never reached the queue.

**Duplicates:** a queue can deliver a message twice. Every event has its own ID, which stays the same in a copy. The server remembers what it sent, and a receiver can recognise a second copy by the ID.

**Addresses:** only https, only public hosts and IP addresses, and no redirects. The address must answer a signed challenge before it gets any event.

## Decisions

- **Subscriptions are per user, in their `UserState` Durable Object.** It is simple, and one user's addresses and secrets stay with that user. The price: for each event the server asks the Durable Object of every member. One object per company would be one place to ask, but it would hold everybody's secrets. That would be better for a company with very many members.
- **The target's "already sent" mark is in the outbox, not in `UserState`.** It belongs to the whole company, and it must be saved together with the order. A unique line for each month and target does that.
- **The threshold is the playbook's `monthly_sales_target`** from Step 10, so there is one target and not two.
- **Any member may subscribe.** The events hold nothing that a member can't already see. Imported orders are old ones and make no events.
- **No push delivery.** A Worker would have to hold a connection open for every user.
- **Two details follow ChatGPT's documentation where the extension's text says something else:** the `webhook-id` is the event's ID, and a failed callback has the error number -32015.

## Example flow: from an event to a report

1. An order brings the month's sales over the target, and `sales.threshold_reached` arrives with the month in it.
2. The model calls `generate_sales_report` for that month.
3. The report widget shows the result, and an admin can approve it.

I did this in Claude: "The sales target was reached. Make the sales report for that month and show it to me." (`claude-report.png`)

To trigger the events yourself: set a target with `update_company_playbook`, create an order (`order.created`), and go on until the month's total reaches the target (`sales.threshold_reached`). Then ask for `list_recent_events`.

## Client support

Checked on 2 January 2027, with the [support matrix](https://modelcontextprotocol.io/extensions/client-matrix) and each app's own documentation.

| App | Events | What I saw |
| --- | --- | --- |
| Claude Code | Poll, as a beta | The event arrived by itself (`claude-code-event.png`) |
| Claude (claude.ai) | Not supported | `list_recent_events` works (`claude.png`) |
| ChatGPT | Webhook, on Plus and higher plans | My plan is Free, so it could not subscribe (`chatgpt-subscribe.png`). `list_recent_events` works (`chatgpt.png`) |

So webhook delivery is proved in the tests, with a pretend receiver that checks the signature itself, and not with the real ChatGPT.

In Claude Code, events worked only when the server was added with `claude mcp add`. Through the claude.ai connector it could not list them.

## Proof

299 tests pass. For this step they include:

- **Tenant isolation:** an event, a subscription or a polling bookmark of one company never reaches another, also when a queue message mixes two companies up.
- **Authority at run time:** a member is removed while an event is on its way and gets nothing. A demoted admin is still a member and still gets it.
- **Duplicates:** the same message twice is sent once. If it is sent again after a lost answer, the ID is the same.
- **Failures:** a queue that is down, a receiver that is down, and an order that is undone.
- **Dangerous addresses:** private networks by number, by name or by redirect are refused.

I also put six mistakes into the code on purpose, and the tests caught each one.

## Client tests

Tested on 2 January 2027 with two accounts, both mine: Ali, in a shared-tier company, in Claude and Claude Code, and Hina, in an enterprise company with its own database, in ChatGPT.

| | Result |
| --- | --- |
| Ali: a target of 5,000 PKR, then three orders of 3,100 PKR | Three `order.created`, and one `sales.threshold_reached`, with the second order. The third order made no second one |
| Hina: one order of 1,550 PKR | One `order.created`. Nothing of Ali's company was visible |
| Claude Code: subscribed, then an order in claude.ai | `SO-1082` arrived by itself about a minute later |

Both live databases were checked afterwards: each event is only in its own company's database. I did not check the hourly check on the live server, only in the tests.

## Practice

Not done yet.

## Reflection

- What I learned: how a notification comes to Claude through an event.
- What was hard, and how I got past it: understanding this step was hard. Claude explained it to me until I understood it.
- What I will learn next on my own: the next step of the bootcamp.
