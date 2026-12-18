# Step 01 notes: Hello World: A Minimal Remote MCP Server on Cloudflare

Live server: https://learn-mcp-step-01.owais-piaic.workers.dev/mcp
Route: On my own
Hours: in class 0 · at home 2-4 · total 2-4

## What I built and how to run it

If you give this server a name, it greets you by that name. If you ask for the time, it tells you the time in any timezone, such as Asia/Karachi. If you don't give a timezone, it uses UTC.

Run these from the `step-01-hello-world/` folder:

| Job | Command |
| --- | --- |
| Install the packages | `npm install` |
| Run the server on my computer | `npm run dev` (then use the `Local:` URL it prints, plus `/mcp`) |
| Open the MCP Inspector | `npx @modelcontextprotocol/inspector@2.20.0` |
| Run the tests | `npm test` |
| Check the types | `npm run typecheck` |
| Deploy to Cloudflare | `npx cf auth login` once, then `npm run deploy` |

## My decisions

The server is built fresh for every request because one server can handle only one connection at a time. If the first request is slow and a second one arrives, the server can't answer it and returns an error.

## Practice

Practice: 1 C, 2 D, 3 A, 4 A, 5 A, 6 B, 7 B, 8 A, 9 B, 10 C, 11 D, 12 C, 13 C, 14 A, 15 A

## Reflection

- What I learned: How to build an MCP server, call its tools with the Inspector, put my MCP server live on Cloudflare, and connect it to Claude and ChatGPT as a connector.
- What was hard, and how I got past it: Nothing was very hard. At first I was confused about the difference between the local server and the Inspector. Then I understood that the local server runs our code and has no UI, and the Inspector connects to it only for testing.
- What I will learn next on my own: Step 02 and the steps after it.
