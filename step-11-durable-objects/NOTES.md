# Step 11 notes: Per-user state with Durable Objects

Live server: https://learn-mcp-step-11.owaisworkersdev.workers.dev/mcp
Route: On my own
Hours: 1

## What I built and how to run it

The server can now remember a user between messages. Each user has a small object of their own on Cloudflare, `UserState`. It holds two things: the order they are building, and when they last called the tools that write.

| Tool | What it does |
| --- | --- |
| `add_to_draft` | Adds products or a customer, or changes a quantity. Quantity 0 takes a product out |
| `view_draft` | Shows the draft |
| `clear_draft` | Throws the draft away |
| `submit_draft` | Saves the draft as a real order in Neon, then clears it |

- **Rate limit:** the nine tools that write accept 20 calls per user in any 60 seconds. Tools that only read have no limit.
- **Alarm:** a draft nobody has touched for 24 hours is cleared.

```
npm test                  run the tests
npm run db:migrate:all    bring every database up to date
npm run deploy            build and deploy
```

The object is in `src/user-state.ts`, and the tools are in `src/index.ts`.

## How it works

- **The name decides whose object it is.** It is `org:<orgId>:user:<userId>`, made from the verified sign-in and never from a tool's input. If a tool could send the name, one user could open another user's draft.
- **The `/mcp` handler is still stateless.** The old `McpAgent` pattern kept one object for each MCP session, so a new chat started empty. Here the object belongs to the user, so the draft is still there in a new chat or another app.
- **When no requests arrive,** Cloudflare removes the object from memory, but its storage stays. The alarm wakes it 24 hours after the last change, and it clears the draft.
- **Why not KV:** a KV copy can be up to a minute old, so many calls at once would all read the same old count. One object does one thing at a time, so its count is exact.

## My decisions

- **`add_to_draft` gets the new total, not the amount to add.** I chose this because, if the connection breaks and Claude sends the call again, the quantity is still right.
- **Save in Neon first, then clear the draft.** The other way round, a failed save would lose the whole draft.
- **The draft's ID is saved with the order** (migration `0013`), and one draft can make only one order. If the reply to a submit is lost, submitting again returns the same order.
- **Any 60 seconds, not clock minutes.** With clock minutes, 20 calls at 10:00:59 and 20 more at 10:01:00 would all pass.
- **If the limit can't be checked, the call is refused.**
- **A second Cloudflare account.** The free plan allows 10 Hyperdrive configs per account. The first account had 9, and this step needs 2.

## Proof

179 tests pass. They include 25 calls at the same moment (exactly 20 get through), the same user ID in two companies (two separate objects), a submit whose reply was lost, and the alarm. To check the tests, four bugs were planted: the company left out of the object's name, no check for an order already made from the draft, one tool without the limit, and an alarm that ignores the draft's age. The tests caught all four.

`npx cf durable-objects namespaces list` shows `learn-mcp-step-11_UserState`, with SQLite storage.

## Client tests

Tested on 31 December 2026 with two accounts, both mine: Ali, in a shared-tier company, in Claude, and Hina, in an enterprise company with its own database, in ChatGPT.

| Test | Ali in Claude | Hina in ChatGPT |
| --- | --- | --- |
| Draft over three messages: Rice 10, Tea 4, then Rice 15 in total | Rice 15 and Tea 4 (`claude.png`) | Rice 15 and Tea 4 (`chatgpt.png`, `chatgpt-submit.png`) |
| Submit | `SO-1078`, 26,010, draft empty (`claude-submit.png`) | `SO-1078`, 26,010, draft empty (`chatgpt-submit.png`) |
| 25 calls to `add_to_draft` at once | 20 worked, 5 refused (`claude-rate-limit.png`) | 10 calls reported: 2 worked, 8 refused (`chatgpt-rate-limit.png`) |

The two orders have the same number because each company counts its own. I had both databases checked afterwards: each order is there once, in its own company's database.

**ChatGPT didn't finish the 25 calls.** It said that its own limit stopped the batch of 25, and it then sent 10. Only 2 of those worked. The server allows 20 a minute, so 18 calls were probably counted just before, from the batch that ChatGPT called rejected. I didn't confirm this in the server's logs. The error itself reached ChatGPT correctly.

After Claude's 20 accepted calls, the quantity was still 1, because each call sent the total.

## Practice

Not done yet.

## Reflection

- What I learned: how a draft order is kept in the diary (the user's own object), updated there, and then becomes a real order. When many calls are sent at once, those up to the limit go through and the rest are stopped.
- What was hard, and how I got past it: the idea of updating the quantity of an order that is already in the diary. I understood it when Claude explained it to me.
- What I will learn next on my own: the next steps of the bootcamp.
