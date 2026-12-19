# Step 02 notes: Designing Good Tools

Live server: https://learn-mcp-step-02.owais-piaic.workers.dev/mcp
Route: On my own
Hours: in class 0 · at home 4-6 · total 4-6

## What I built and how to run it

I built an MCP server with 4 tools that can read, write and delete notes. In Step 01 we could only get data from the server. Now we can also add notes and delete them.

| Tool | What it does |
| --- | --- |
| `create_note` | Saves a new note |
| `list_notes` | Lists the notes, newest first, without their full text |
| `get_note` | Reads the full text of one note |
| `delete_note` | Deletes one note for good |

Run these from the `step-02-tool-design/` folder:

| Job | Command |
| --- | --- |
| Install the packages | `npm install` |
| Run the server on my computer | `npm run dev` |
| Run the tests | `npm test` |
| Check the types | `npm run typecheck` |
| Deploy to Cloudflare | `npm run deploy` |

## My decisions

- **Keep the notes in KV, not in memory.** If the server restarts, notes in memory are deleted, but notes in KV stay saved.
- **Put "Stockroom" in the tool descriptions.** Stockroom is my client's name, and Claude and ChatGPT use the description to decide which tool to call.

## Testing in Claude and ChatGPT

- **First test:** both apps saved the notes in their own built-in memory, and my KV store stayed empty.
- **Second test:** I named the connector `STEP-02-MCP`, and both apps called the right tools. `claude.png` and `chatgpt.png` show this test.
- **Permission:** Claude asked me before every tool call. ChatGPT asked only before `delete_note`.
- **Not tested yet:** I added "Stockroom" to the descriptions after the second test. I have not checked whether the apps now pick my tools without the connector's name.

The comparison of a bad tool and a good tool is in [tool-comparison.md](tool-comparison.md).

## Reflection

- What I learned: Claude and ChatGPT use a tool's description to decide when to call it.
- What was hard, and how I got past it: The `destructiveHint` and `readOnlyHint` labels. At first I marked `create_note` as read-only. Then I understood that it writes a new note, so `readOnlyHint` is false, and it deletes nothing, so `destructiveHint` is false too.
- What I will learn next on my own: Step 03 and the steps after it.
