# A bad tool and a good tool

Both tools save a note. `do_stuff` is in [`src/bad-tool.ts`](src/bad-tool.ts) and is never registered on the server. `create_note` is in [`src/index.ts`](src/index.ts).

The user says: *"Save a note: Ali wants a price list on Friday."*

| Part | Bad: `do_stuff` | Good: `create_note` | What goes wrong with the bad one |
| --- | --- | --- | --- |
| **Name** | Shares no word with the request | Says the action and the thing | A client that searches tools by the user's words may never find it |
| **Description** | None | Says what it does, when to use it and what it returns | The model has to guess, so it may skip the tool or use it for the wrong job |
| **Input** | `data` and `type` are any text | `title` and `body` have limits, `category` is an enum | The model may send an empty note, or invent types such as "phone" and "Phone call" |
| **Annotations** | None | `readOnlyHint: false`, `destructiveHint: false` | The host can't tell whether the tool is safe |
| **Answer** | `ok` | The new note's ID, as text and as structured data | The model can't open or delete the note it just saved |
| **Errors** | Accepts bad input without a word | Refuses it and lists the allowed values | Bad data is saved, and nobody notices until later |

## Why the good one gets called correctly more often

The model never reads the code. It sees only the name, the description, the input schema and the annotations.

1. **It picks the right tool**, because the name and description use the user's own words.
2. **It sends the right input**, because the schema shows what is allowed and refuses the rest.
3. **It can recover**, because a refused call says how to fix it.
4. **It can continue**, because the answer holds the ID the next tool needs.

This comparison is reasoning from how the tools are described, not a measurement. The test of `create_note` with real prompts in Claude and ChatGPT comes after the deploy.
