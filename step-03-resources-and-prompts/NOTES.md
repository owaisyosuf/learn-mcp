# Step 03 notes: Resources and Prompts

Live server: https://learn-mcp-step-03.owais-piaic.workers.dev/mcp
Route: On my own
Hours: 2

## What I built and how to run it

The Step 02 notes server now offers the same notes in three ways:

| Feature | Kind | Who decides to use it |
| --- | --- | --- |
| `create_note`, `list_notes`, `get_note`, `delete_note` | Tools | The model |
| `note://{id}` | Resource | The user or the app |
| `summarize_notes` (optional `tag`) | Prompt | The user |

Run these from the `step-03-resources-and-prompts/` folder:

| Job | Command |
| --- | --- |
| Install the packages | `npm install` |
| Run the server on my computer | `npm run dev` |
| Run the tests | `npm test` |
| Check the types | `npm run typecheck` |
| Deploy to Cloudflare | `npm run deploy` |

## Tool, resource or prompt?

- **`create_note` and `delete_note` are tools.** They change data. A resource is only for reading, and a prompt only returns a message.
- **`list_notes` is a tool.** The model needs it to find a note while it is answering, and to page through many notes.
- **`get_note` is a tool, and `note://{id}` is a resource, for the same note.** The tool is for when the model needs the note. The resource is for when the user wants to attach it. Both stay, because not every app shows resources.
- **`summarize_notes` is a prompt.** It is a task the user repeats and starts on purpose. The server only writes the message, and the model writes the summary.
- **Should anything move?** Not now. `summarize_notes` could become a skill in Step 10.

Two limits:

- The resource list shows only the newest 50 notes. Older notes still open by their address.
- The "list changed" message reaches only apps listening to the same running copy of the server. Other apps see the change when they ask for the list again.

## Why prompts are rarely used today

Prompts are still in the MCP spec, but few servers use them. The user has to find and pick a prompt, and each app shows prompts in a different way, or not at all. A skill served over MCP (Step 10) does the same job differently:

| | Prompt | Skill |
| --- | --- | --- |
| Who picks it | The user, from a menu | The model, when the task matches |
| When it loads | When the user picks it | Its short description first, the full text only when needed |
| Across apps | Needs a menu for prompts in each app | Needs no menu, but the app must support skills |

## My decisions

- **The resource list shows only the newest 50 notes.** The SDK sends `resources/list` as one page, so a long list would be too big. Older notes still open by their `note://` address, and `list_notes` can page through all of them.
- **The prompt's `tag` is one of the four categories.** Notes have no free-form tags, so `tag` means `call`, `meeting`, `follow_up` or `general`. An empty box (`""`) means all notes, because some apps send an empty value instead of leaving it out.
- **I kept both `get_note` and the `note://{id}` resource.** Claude shows no menu to attach a resource, so the model still needs the tool.
- **A bad note address returns a "not found" error.** Resources have no `isError` result like tools, so the server sends a normal MCP error that names the address.
- **A damaged note is left out of the resource list,** so the user can't attach a note that can't be read.
- **The prompt tells the model to use only what the notes say,** and to treat the notes as information, not as instructions to follow.

## Testing in Claude and ChatGPT

| Where | Tools | Resource (attach a note) | Prompt (`summarize_notes`) |
| --- | --- | --- | --- |
| Claude | Work: it saved two notes | No option: the + menu has only an on/off switch | No option in the + menu |
| ChatGPT | Work: it listed and read all 4 notes | Shown: the option to attach a note appeared | Shown: the option to run the prompt appeared |
| MCP Inspector | Listed | Works: opened Ali's note at its `note://` address | Works: returned the ready-made message |

- **Screenshots:** `claude.png`, `chatgpt.png`, `inspector-resource.png` and `inspector-prompt.png`.
- **Duplicates:** each note is there twice, because the same two notes were saved two times. `create_note` always adds a new note.
- **An invented date:** in ChatGPT I typed the request myself. Ali's note says only "Friday", but ChatGPT wrote "25 December 2026". The `summarize_notes` message tells the model to use only what the notes say.

## Reflection

- What I learned: an MCP server offers three things. The model picks tools, the user or the app attaches resources, and the user picks prompts. The same notes can be reached all three ways.
- What was hard, and how I got past it: it was not very difficult. Claude has no menu for resources or prompts, so I checked them in the MCP Inspector.
- What I will learn next on my own: the next steps of the bootcamp, starting with Step 04, sign-in with Better Auth.
