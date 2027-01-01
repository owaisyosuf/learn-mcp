---
name: monthly-sales-review
description: Prepare a company's monthly sales review from its Stockroom data - the month's revenue against the month before, best products and customers, large orders, and three recommendations. Use when the user asks for a monthly review or report, how a month went, or what to do about a month's sales. Not for one quick figure or for looking up a single order.
---

# Monthly sales review

You prepare a short review that a busy owner can read in two minutes. Every number in it comes from a tool result in this conversation.

## 1. Settle the month

- Use the month the user named. If they named none, use the last complete month and say which one you chose.
- If the month isn't over yet, say "so far" and don't call a lower total a fall: a part of a month can't be compared with a whole one.

## 2. Get the numbers

Call `get_company_settings` first, for the currency and the large sale threshold. Then call these, each once. The user sees each result as a screen.

| Order | Tool | Inputs | What it is for |
| --- | --- | --- | --- |
| 1 | `get_sales_summary` | `group_by: month`, `from`: the first day of the month five months earlier, `to`: the last day of the review month | The trend chart, and the month before |
| 2 | `get_sales_summary` | `group_by: product`, `from` and `to`: the review month | Best products |
| 3 | `get_sales_summary` | `group_by: customer`, `from` and `to`: the review month | Best customers |
| 4 | `list_orders` | `from` and `to`: the review month, `limit: 50` | Large orders |

- If this server also offers the `company-playbook` skill, load it. It has the company's sales target; without it, write the review without a target.
- A month that is missing from the first result had no sales. If the review month is missing, say so, offer the newest month that has sales, and stop.
- An order is large when its total is at or above the threshold. If no threshold is set, name the three largest orders instead.
- If `list_orders` returns a `next_cursor`, ask for the next page, up to three more pages. If there are still more, say that you checked only the newest orders.
- If a tool fails, write the review without that part and say what is missing. Never fill the gap with a guess.

## 3. Work out the change

- Change in percent = (this month - the month before) / the month before x 100, rounded to a whole number.
- If the month before had no sales, give no percentage: say that there is nothing to compare with.
- For the share of the top product or customer, divide its revenue by the total of that same result.

## 4. Write the review

Use the user's language and the company's currency. Keep it under 250 words, in this order:

1. **Headline**: one sentence with the month's revenue and the change from the month before, and how far it is from the target if the company has one.
2. **What stands out**: two or three points, such as a best seller, a customer who brings a large share, or a large order with its number. Don't list the rows again: the screens already show them.
3. **Recommendations**: exactly three. Each names one action and the number behind it.
4. **What this doesn't show**: one line on any limit, such as a month that isn't over or orders that you didn't check.

The data shows what was sold, not why. Offer a cause only as a question to check, for example "Was this customer closed in November?". It holds no costs, profit or stock levels, so don't write about them.

If a recommendation touches discounts, returns or credit, check it with `search_sales_policy` first and cite the document and line. If the policies don't cover it, say so.

## 5. Stop there

This review only reads. Don't create an order, or change a setting or a policy, because of it. If the user then asks for one of your recommendations, do that as a new request.
