# Step 09 notes: Generative UI with MCP Apps

Live server: https://learn-mcp-step-09.owais-piaic.workers.dev/mcp
Route: On my own
Hours: 0.5
Defence video: not needed for this step

## What I built and how to run it

Three tools now show a screen in the chat. The model picks the tool from the user's question, and the tool brings its screen.

| Ask | Tool | Screen |
| --- | --- | --- |
| Show me the latest orders | `list_orders` | A table, with a button for the next page |
| How are sales going this year? | `get_sales_summary` | A bar chart by month, product or customer, with a table view |
| I want to add an order for Bilal Store | `open_order_form` | A form. **Save order** calls `create_order` |

```
npm run build:widgets     build the screens (also runs before dev, test and deploy)
npm run preview:widgets   look at the screens with sample data, without an AI app
npm test                  run the tests
npm run deploy            build and deploy
```

Each screen is one HTML file with React inside, served as a `ui://` resource. The code uses only the standard `@modelcontextprotocol/ext-apps` package, so the same screens work in Claude and ChatGPT. An app without screens still gets the tool's text.

## How the form saves an order

1. `open_order_form` only reads. It returns the company's customers and products, and fills in what the user already said.
2. The user presses **Save order**. The screen asks the AI app to call `create_order`.
3. The AI app sends the call to my server with the user's sign-in. The server checks the company and the input again, then saves.
4. The screen shows the order number and tells the model that the order was saved.

## My decisions

- **The screens hold no company data and no secrets.** Their files are the same for everyone. Data comes only from tool calls, and the server checks the company on each one. See [TENANCY.md](TENANCY.md).
- **The screens can't reach any website.** Their security policy lists no outside addresses.
- **A separate tool opens the form.** Opening a form must not save anything, so `open_order_form` is read-only and `create_order` does the saving.
- **The save button is a plain button.** A normal form submit does nothing inside the locked frame of an AI app, so the button's click does the work.
- **Each screen's address has a version** (`orders-table-v1.html`). AI apps keep copies, so I raise the number when a screen changes.

## Client tests

Two accounts, both mine: Ali, admin of a shared-tier company, and Hina, admin of an enterprise company with its own database. Both companies have the same demo data, so I saved a different order in each.

| Test | Ali in Claude | Hina in ChatGPT |
| --- | --- | --- |
| Latest orders | Table (`claude-orders.png`) | Table (`chatgpt.png`) |
| Sales this year | Chart, PKR 790,555 from 77 orders (`claude.png`) | Chart, the same total (`chatgpt-chart.png`) |
| Order for Bilal Store | Saved 3 x Basmati Rice 5kg, PKR 4,650 (`claude.png`) | Saved 7 x Desi Ghee 1kg, PKR 14,700 (`chatgpt-form.png`) |
| Dark theme | Yes | Yes |

Both orders got the number SO-1078, because each company has its own numbering. I had both databases checked afterwards: each order is there once, in its own company only.

What was different: Claude wrote a short text under each screen. ChatGPT repeated more of the numbers in its own words and cards. The boxes under the chart in `chatgpt-chart.png` are from ChatGPT, not my server.

Error states (empty fields, a refused order, no clear answer) were checked in the preview, not in the live apps.

## Practice

Not done yet.

## Reflection

- What I learned: how to show our data as a table in the chat, and that React makes the table work.
- What was hard, and how I got past it: nothing was hard in this step.
- What I will learn next on my own: the next steps of the bootcamp.
