import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

// The factory: it runs once for EVERY request and returns a brand-new server.
// Nothing about one request can leak into another, because nothing is shared.
function createServer(): McpServer {
	const server = new McpServer({ name: "learn-mcp-step-01", version: "1.0.0" });

	server.registerTool(
		"greet",
		{
			title: "Greet",
			description:
				"Return a friendly greeting for one person. Use this when the user asks to greet or say hello to someone by name.",
			inputSchema: z.object({
				name: z
					.string()
					.trim()
					.min(1)
					.max(100)
					.describe("The name of the person to greet, for example 'Ayesha'."),
			}),
			outputSchema: z.object({ greeting: z.string() }),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async ({ name }) => {
			const greeting = `Hello, ${name}! Welcome to your first remote MCP server.`;
			return {
				// content is for the model to read; structuredContent is for programs.
				content: [{ type: "text", text: greeting }],
				structuredContent: { greeting },
			};
		},
	);

	server.registerTool(
		"get_time",
		{
			title: "Get current time",
			description:
				"Return the current date and time. Use this when the user asks what time or date it is, in UTC or in a given timezone.",
			inputSchema: z.object({
				timezone: z
					.string()
					.max(64)
					.optional()
					.describe("IANA timezone name, for example 'Asia/Karachi'. Defaults to 'UTC'."),
			}),
			outputSchema: z.object({
				timezone: z.string(),
				local_time: z.string(),
				utc_time: z.string(),
			}),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async ({ timezone = "UTC" }) => {
			const now = new Date();
			let localTime: string;
			try {
				localTime = new Intl.DateTimeFormat("en-GB", {
					dateStyle: "full",
					timeStyle: "long",
					timeZone: timezone,
				}).format(now);
			} catch {
				// Intl throws on an unknown timezone. Tell the model how to fix its call.
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `Unknown timezone "${timezone}". Use an IANA name such as "Asia/Karachi" or "Europe/London".`,
						},
					],
				};
			}
			return {
				content: [{ type: "text", text: `The time in ${timezone} is ${localTime}.` }],
				structuredContent: {
					timezone,
					local_time: localTime,
					utc_time: now.toISOString(),
				},
			};
		},
	);

	return server;
}

// The handler: created once, when the Worker starts. It holds no request data,
// and it answers only at /mcp, its default route.
const handler = createMcpHandler(createServer);

export default {
	fetch(request, env, ctx) {
		return handler(request, env, ctx);
	},
} satisfies ExportedHandler;
