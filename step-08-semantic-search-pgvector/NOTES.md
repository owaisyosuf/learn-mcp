# Step 08 notes: Semantic search with pgvector

Live server: https://learn-mcp-step-08.owais-piaic.workers.dev/mcp
Route: On my own
Hours: 1.5
Defence video: not recorded yet

## What I built and how to run it

The server now searches company policies and product descriptions by meaning. Three new tools:

| Tool | Who may use it | What it does |
| --- | --- | --- |
| `search_sales_policy` | everyone in the company | Returns up to 3 rules with document and line, or abstains |
| `find_products` | everyone in the company | Finds products by what they are for |
| `add_policy_document` | admins only | Adds a policy document, or replaces the one with the same name |

```
npm run embed -- <org ID> <folder> [SETTING_NAME]   load a company's policies with the real model
npm run eval:retrieval                               measure the search with the real model
npm run eval:retrieval -- --test                     the same with the test embedder, as CI does
npm run explain:search                               see when the vector index is used
npm run try:codes                                    the product-code experiment
```

The passages and embeddings live in Neon, in the same databases and under the same row-level security as the sales data. The tenancy rules and tests are in [TENANCY.md](TENANCY.md).

## Measuring the search

The question set is [evals/retrieval.json](evals/retrieval.json): 12 questions, 6 per company, 5 with an answer and 1 without.

| Model | Threshold | Found in the top three | Abstained correctly |
| --- | --- | --- | --- |
| `@cf/baai/bge-m3` (real) | 0.55 | 10/10 | 2/2 |
| Test embedder (CI) | 0.2 | 9/10 | 2/2 |

Why 0.55: at 0.45 one off-topic question got an answer, and at 0.65 only 7 of 10 rules were found. The lowest score of a right rule was 0.60, and the highest score of a question without an answer was 0.46. Twelve questions is a small set, so it should grow with real users' questions.

CI is [.github/workflows/step-08.yml](../.github/workflows/step-08.yml). It fails if either number drops. Tests that need Neon skip themselves there and run on my computer.

## My decisions

- **One rule is one passage**, so a citation points to one line.
- **No hybrid search yet.** Search by words alone found 9/10. I tried three questions with made-up product codes. The right product came first by meaning, but scored only 0.42 to 0.51, so the tool would abstain. Search by words found all three. The catalog has no codes today, so it isn't needed yet.
- **Questions go to the tool in English.** A question in Roman Urdu got a wrong rule with a score of 0.38, so the tool asks the model to translate first.

## Index and cost

| Passages | What Postgres did | Time |
| --- | --- | --- |
| 12 | Compared them all | 0.15 ms |
| 3,000 | Used the vector index | 1.3 ms |
| 3,000, index switched off | Compared them all | 20 ms |

- The index covers all companies. In a trial, a small company beside a big one got 0 results from it. With `hnsw.iterative_scan` on, it got all 3.
- 1,000 passages take about 4.1 MB, and about as much again in the index.
- Embedding 1,000 short rules uses about 30 of the 10,000 free Workers AI neurons a day (an estimate from their length).

## Client tests

Two accounts, both mine: Ali, admin of a shared-tier company, and Hina, admin of an enterprise company with its own database. I asked both the same three questions.

| Question | Ali in Claude (`claude.png`) | Hina in ChatGPT (`chatgpt.png`) |
| --- | --- | --- |
| Can I give a new customer a 15% discount? | No, 5% at most (`discounts.md`, line 4), and 10% on any order (line 3) | No, 5% at most on any order (`discounts.md`, line 3), and none on a new customer's first order (line 4) |
| How many days of annual leave do our staff get? | Not covered by the policies | Not covered by the policies |
| Which product for someone who wants to make roti? | Chakki Atta 10kg | Chakki Atta 10kg |

In ChatGPT the picture of the product came from ChatGPT itself. My server returns no pictures.

## Practice

Not done yet.

## Reflection

- What I learned: how to make a vector database, how similarity search works, and how to decide from the similarity value whether to answer and which answer to give.
- What was hard, and how I got past it: the idea of similarity search. I worked through it with Claude until I understood it.
- What I will learn next on my own: I will go deeper into this same topic, with a more detailed briefing from Claude.
