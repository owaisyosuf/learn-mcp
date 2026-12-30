# Step 10 notes: Skills over MCP

Live server: https://learn-mcp-step-10.owais-piaic.workers.dev/mcp
Route: On my own
Hours: 0.5
Defence video: not recorded yet

## What I built and how to run it

The server now offers skills as well as tools. A tool is something the model can do. A skill is a written procedure for doing a job well with those tools.

| Skill | Who gets it | What it holds |
| --- | --- | --- |
| `monthly-sales-review` | Every company, the same text | Which tools to call, in which order, and how to write the review |
| `company-playbook` | Only the company it belongs to | That company's monthly sales target, product terms and sign-off steps |

An admin changes the playbook with the `update_company_playbook` tool. A company without a playbook is offered only the shared skill.

```
npm test                  run the tests
npm run db:migrate:all    bring every database up to date
npm run deploy            build and deploy
```

The shared skill is in `skills/monthly-sales-review/SKILL.md`, next to the tools it uses. `src/skills.ts` offers the skills and `src/playbook.ts` builds the playbook.

## What the SDK does, and what we decide

`@modelcontextprotocol/server/ext/skills` answers `skills/list` and `skills/get`, serves the files through `resources/read`, and checks each entry. We decide which skills a caller may see, and that every answer is `cacheScope: "private"`.

## My decisions

- **A new Neon project, `learn-mcp-2`.** The old project had 10 of its 10 free branches in use. A new project meant that I didn't have to delete a branch of an earlier step.
- **The playbook's text is data, not instructions.** An admin writes it, but it reaches the AI of everyone in the company. It is quoted under its own heading, and line breaks, tags and backticks are refused. The real lock is that every tool checks the company and the role itself. See [TENANCY.md](TENANCY.md).
- **No admin's text in a skill's name or description.** AI apps can show those before anyone approves the skill.
- **One address for every company's playbook.** The company comes from the sign-in, so there is no other address to guess.
- **A new digest for every change.** The digest is made from the text, so an app can see that a skill changed and ask for approval again.

## Tools and skills: what belongs where

I reviewed every tool description beside the skills. A description keeps what the tool does and the rules for every call, because an app without skills still sees it. Steps that use several tools belong in the skill.

One thing changed: `get_sales_summary` told the model to reply in one or two sentences, which clashed with the review's own format. It now lets a skill's format win. No other description held a procedure across tools.

## Proof

156 tests pass. They ask for the playbook as two companies, one in each database, through `skills/list`, `skills/get` and `resources/read`. A member can read the playbook and can't change it. To check the tests, two bugs were planted (one playbook for everybody, and no admin check), and the tests caught both.

## Client tests

Tested on 30 December 2026 with two accounts, both mine: Ali, admin of a shared-tier company, in Claude, and Hina, admin of an enterprise company with its own database, in ChatGPT. Both have the same demo orders but different playbooks. Each review was asked for in a new chat.

| Test | Ali in Claude | Hina in ChatGPT |
| --- | --- | --- |
| Save the playbook | Target, product term and sign-off step saved (`claude-playbook.png`) | Target and sign-off step saved. The return rule went into a policy document, `cooking-oil-returns.md`, as the tool's description asks (`chatgpt-playbook.png`) |
| November review: revenue | PKR 95,730, correct | PKR 95,730, correct |
| Compared with the target | 80,000: PKR 15,730 above, correct (`claude.png`) | 120,000: PKR 24,270 below, correct (`chatgpt.png`) |
| Followed `monthly-sales-review` | Yes: trend, products, customers and orders, then three recommendations and what the review doesn't show (`claude-charts.png`, `claude.png`) | No: one chart for November only, no comparison with October, and one recommendation |

Claude also used the playbook's product term: it noticed that two orders for Basmati Rice were not full cartons of 10.

Each company saw only its own target. I had both databases checked afterwards: each playbook is there once, in its own company's database.

**Client support.** On that day the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) listed no support for Claude and partial support for ChatGPT, while the bootcamp says that Claude has it in public beta. What I saw:

- **Claude loaded both skills.** Its step list says "Loaded skill monthly-sales-review (STEP-10)" and "Loaded skill company-playbook (STEP-10)" (`claude-skills.png`). Before the second one, it shows one failed try to load the playbook by its address, `skill://company-playbook/SKILL.md`. The error is Claude's own: "that address names the skill STEP-10:company-playbook. Invoke Skill with skill 'STEP-10:company-playbook' to load it." So Claude opens a skill by its name, not its address. The next try, by name, worked.
- **ChatGPT named no skill.** Its step list only says "Reviewed November sales against targets and currency settings" (`chatgpt-steps.png`), and its answer didn't follow the review skill. It had the right target, but I can't tell whether that came from the playbook skill or from its memory of the earlier chat, where I had typed it.

## Practice

Not done yet.

## Reflection

- What I learned: how to make skills myself, and how shared skills work.
- What was hard, and how I got past it: understanding that an admin's text is a string to read, not an order to follow, was a little hard. TODO: how I got past it.
- What I will learn next on my own: the next steps of the bootcamp.
