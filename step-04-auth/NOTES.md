# Step 04 notes: Authorization with Better Auth and D1

Live server: https://learn-mcp-step-04.owais-piaic.workers.dev/mcp
Route: On my own
Hours: 2
Defence video: not recorded yet

## What I built and how to run it

The notes server from Step 03, now behind sign-in. Claude and ChatGPT sign the user in with OAuth when the connector is added, and every call to `/mcp` carries a token.

| Part | What it does | File |
| --- | --- | --- |
| Better Auth | The OAuth server: sign-up, sign-in, consent, tokens, discovery | `src/auth.ts` |
| D1 (`learn-mcp-step-04-auth`) | Users, sessions, OAuth clients, companies, members and roles | `migrations/0001_better_auth.sql` |
| Login and consent pages | Plain HTML, email and password | `src/pages.ts` |
| Guard on `/mcp` | Checks the token, then the membership in D1 | `src/index.ts`, `src/identity.ts` |
| CIMD fetcher | Fetches an app's Client ID Metadata Document safely | `src/cimd-fetch.ts` |
| Workers KV (`learn-mcp-step-04-notes`) | The notes, one corner per user | `src/index.ts` |

Tools: `create_note`, `list_notes`, `get_note`, `delete_note`, and the new admin-only `list_company_members`. The `note://{id}` resource and the `summarize_notes` prompt from Step 03 are still there.

Run these from the `step-04-auth/` folder:

| Job | Command |
| --- | --- |
| Install the packages | `npm install` |
| Make a local secret | copy `.dev.vars.example` to `.dev.vars` and put a long random string in it |
| Create the auth tables on my computer | `npm run db:migrate:local` |
| Run the server on my computer | `npm run dev` |
| Run the tests | `npm test` |
| Check the types | `npm run typecheck` |
| Create the auth tables on Cloudflare | `npm run db:migrate:remote` |
| Deploy to Cloudflare | `npm run deploy` |
| Rebuild the auth schema after changing plugins | `npm run auth:generate` |

## How a call gets from sign-in to an answer

1. Claude calls `/mcp` without a token. The server answers **401**, with a `WWW-Authenticate` header that points to `/.well-known/oauth-protected-resource`.
2. Claude reads that document, finds our auth server (`/api/auth`), and opens the `/login` page in the browser.
3. The user signs up or signs in with email and password. Better Auth stores only a hash of the password in D1.
4. On sign-up the server makes the user a personal company, with the user as its `admin`.
5. The `/consent` page asks "Allow access?". After **Allow**, Claude swaps a one-time code for an access token (1 hour) and a refresh token.
6. Every call to `/mcp` sends the access token. The guard checks its signature, expiry, issuer and audience (it must be for this `/mcp`), then looks up the user's membership and role in D1.
7. The tools run for that user only. Notes are kept under `org:<orgId>:user:<userId>:note:<noteId>`.
8. After an hour, Claude uses the refresh token to get a new access token, without asking for the password again.

## My decisions

- **Email and password sign-in.** It needs no Google or GitHub app, so it is the simplest way to test. SSO with a company's identity provider (optional instruction 9) is left for later.
- **D1 holds sign-in data only.** Notes stay in KV. Sign-in data has links between tables (user, session, company, member) and must never be a minute out of date, which KV can be.
- **The company comes from the token, never from a tool argument.** The token's `org_id` is set by the server when the user connects. No tool takes a company or user ID.
- **The role is read from D1 on every call, not kept in the token.** So removing someone from a company, or changing their role, takes effect on their next call. A test removes a member and checks that the next call gets 403.
- **The person who creates a company is its `admin`.** Anyone else added to it would be a `member`. An unknown role is treated as `member`, the one with fewer rights.
- **`list_company_members` checks the role inside the tool, on every call.** Hiding a tool from a list would not stop a direct call.
- **Client ID Metadata Documents first, Dynamic Client Registration as a fallback.** Both Claude (`https://claude.ai/oauth/mcp-oauth-client-meta`) and ChatGPT (`https://chatgpt.com/oauth/client.json`) connected with CIMD; D1 shows both as clients with those URLs as their IDs. Registration stays on only because the spec still allows it for older apps.
- **My own CIMD fetcher.** Better Auth's fetcher uses Node's DNS and HTTPS modules, which Workers don't have. Mine allows only `https` to a public host name, refuses redirects (301, 302, 303, 307, 308) and lets 304 Not Modified through, because the plugin revalidates a cached document.
- **The first deploy needed the secret at the same time.** A new Worker with a required secret can't get the secret before it exists, so the first deploy ran with `--secrets-file` from a temporary, git-ignored file, which I deleted straight after.

## Security review

| Area | What I checked | Result |
| --- | --- | --- |
| Token validation | Signature against our own keys, expiry, issuer, audience = this `/mcp` | Done by `requireMcpAuth`; tests for no token and a made-up token |
| Company and role | From the token and D1, never from tool input; role re-read on every call | Tests for another user's note, a member calling the admin tool, a removed member |
| Redirect URIs | Registered clients must use `https` redirect URIs (loopback only for local apps); CIMD clients use the URIs in their own document | Better Auth refuses others |
| CIMD fetcher | `https` and public hosts only, no redirects, 304 allowed | 12 tests |
| Secrets | `BETTER_AUTH_SECRET` is a Worker secret and a git-ignored `.dev.vars`; only `.dev.vars.example` is committed | No secret in the code or git |
| CORS | `/mcp` allows any origin, but it uses bearer tokens, not cookies, so another site can't call it as the user. The login and consent pages refuse to be framed | OK |
| Left for later | Better Auth's rate limit keeps its counts in each Worker copy's memory, so it is weak on Workers. Open client registration lets anyone add a client row. A Durable Object limit (Step 11) and closing registration are better | Noted |

## Testing in Claude and ChatGPT

| Where | Signed in as | Result |
| --- | --- | --- |
| Claude | my account | Signed up, allowed access, saved a note, listed notes, and `list_company_members` showed me as `admin` |
| ChatGPT | a second account | Signed in and listed notes: **0 notes** |

- **What happened in ChatGPT:** I typed my email with one letter missing, so ChatGPT's sign-in created a second account with its own company. That account saw none of the notes I saved from Claude. It was an accident, but it shows the tenant isolation working on the live server: one user's notes are not visible to another user.
- **Reconnecting skipped the login form.** The browser still had a sign-in cookie for the second account, and that account had already allowed ChatGPT. Deleting that account's sessions in D1 brought the login form back.
- **Duplicates:** Claude saved the same note twice, a minute apart. `create_note` always adds a new note.
- **Screenshots:** `claude.png` (save, list, admin tool) and `chatgpt.png` (the second account sees no notes).

## Tests

59 tests pass (`npm test`): the 40 Step 03 tests, now sent with a real token from a test sign-in, 7 sign-in and isolation tests in `test/auth.test.ts`, and 12 CIMD fetcher tests in `test/cimd-fetch.test.ts`.

## Reflection

- What I learned: the whole sign-up and sign-in process: how Better Auth and D1 work together, why a password is stored only as a hash, and what tokens and sessions are.
- What was hard, and how I got past it: understanding what Better Auth and D1 each do, and above all what a token is. An easy example from Claude, a visitor card instead of an ID card, made it clear.
- What I will learn next on my own: making the sign-in page better and adding more to it, and building out companies and clients (inviting people to a company with a role).
