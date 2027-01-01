// What the tools send to their screens. The server uses these as output schemas and the widgets
// check every result against them, so a tool and its screen can't drift apart.
// Only zod is imported here: this file also ends up inside the widgets.
import { z } from "zod";

export const ordersPageSchema = z.object({
	orders: z.array(
		z.object({
			order_no: z.string(),
			order_date: z.string(),
			customer: z.string(),
			city: z.string(),
			items: z.array(z.string()),
			total: z.number(),
		}),
	),
	next_cursor: z.string().nullable(),
	currency: z.string(),
	// The request, repeated: the "Next page" button must ask with the same filters.
	filters: z.object({
		from: z.string().nullable(),
		to: z.string().nullable(),
		customer: z.string().nullable(),
		product: z.string().nullable(),
	}),
	limit: z.number(),
});
export type OrdersPage = z.infer<typeof ordersPageSchema>;

export const SUMMARY_GROUPS = ["month", "product", "customer"] as const;

const totals = { orders: z.number(), units: z.number(), revenue: z.number() };
export const salesSummarySchema = z.object({
	group_by: z.enum(SUMMARY_GROUPS),
	rows: z.array(z.object({ name: z.string(), ...totals })),
	total: z.object(totals),
	groups_not_shown: z.number(),
	currency: z.string(),
	filters: ordersPageSchema.shape.filters,
});
export type SalesSummary = z.infer<typeof salesSummarySchema>;

export const orderFormSchema = z.object({
	customers: z.array(z.object({ name: z.string(), email: z.string(), city: z.string() })),
	products: z.array(z.object({ name: z.string(), price: z.number() })),
	more_customers: z.boolean(), // the company has more than the lists hold
	more_products: z.boolean(),
	currency: z.string(),
	// What the user already said, matched to the lists. customer is an email, because names can repeat.
	prefill: z.object({
		customer: z.string().nullable(),
		items: z.array(z.object({ product: z.string(), quantity: z.number() })),
		not_found: z.array(z.string()),
	}),
});
export type OrderForm = z.infer<typeof orderFormSchema>;

export const MAX_ORDER_LINES = 20;
export const MAX_QUANTITY = 10_000;

export const createdOrderSchema = z.object({
	order_no: z.string(),
	order_date: z.string(),
	customer: z.string(),
	items: z.array(z.object({ product: z.string(), quantity: z.number(), unit_price: z.number(), line_total: z.number() })),
	total: z.number(),
});
export type CreatedOrder = z.infer<typeof createdOrderSchema>;

// create_order ends an error with this only when it is certain. The form offers "try again" only
// then: after any other failure the order may exist, and a second try could make it twice.
export const NOTHING_SAVED = "Nothing was saved.";
