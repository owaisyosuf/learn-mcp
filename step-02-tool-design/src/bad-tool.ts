// A BAD EXAMPLE, on purpose. Nothing imports this file, so no client ever sees this tool.
// It does the same job as create_note in index.ts. Compare the two in tool-comparison.md.
import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadTool(server: McpServer): void {
	server.registerTool(
		// Vague name: it shares no word with "save a note".
		"do_stuff",
		{
			// No description, so the model must guess what the tool does and when to use it.
			// Loose schema: any text passes, even an empty one, and nothing says what "data" is.
			inputSchema: z.object({ data: z.string(), type: z.string().optional() }),
			// No annotations: the host can't tell whether this reads, writes or deletes.
		},
		async ({ data, type }) => {
			await env.NOTES.put(`note:${Date.now()}`, JSON.stringify({ data, type }));
			// No ID in the answer, so the model can't open or delete the note afterwards.
			return { content: [{ type: "text", text: "ok" }] };
		},
	);
}
