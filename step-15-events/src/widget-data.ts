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

export const reportGroup = z.object({ name: z.string(), orders: z.number().int(), units: z.number().int(), revenue: z.number() });
export type ReportGroup = z.infer<typeof reportGroup>;

// How a sales report is going: for generate_sales_report and get_report_status.
export const reportStatusSchema = z.object({
	run_id: z.string(),
	// What the report covers: 2026 for a whole year, or 2026-04 to 2026-09.
	period: z.string(),
	status: z.enum(["needs_confirmation", "running", "waiting_for_approval", "published", "refused", "expired", "failed", "cancelled"]),
	finished: z.boolean(),
	current_step: z.string(),
	stopped_reason: z.string().nullable(),
	started_by_you: z.boolean(),
	started_at: z.string(),
	updated_at: z.string(),
	// What the user who started it must still say yes to. Null if there is no open question.
	to_confirm: z.object({ months: z.number().int(), orders: z.number().int() }).nullable(),
	// Null until the report is published, except for admins, who read it before they approve it. The best few only, so the answer stays small.
	summary: z
		.object({
			currency: z.string(),
			total: reportGroup.omit({ name: true }),
			best_month: reportGroup.nullable(),
			top_products: z.array(reportGroup),
			top_customers: z.array(reportGroup),
		})
		.nullable(),
});
export type ReportStatus = z.infer<typeof reportStatusSchema>;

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
