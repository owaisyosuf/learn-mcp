import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import worker from "../src/index.ts";
import { BASE, connectTestUser, type TestUser } from "./auth-helpers.ts";

// Every request below is sent as this signed-in user (made in beforeAll).
let user: TestUser;
// Where that user's notes live in KV: org:<orgId>:user:<userId>:note:
let PREFIX: string;
beforeAll(async () => {
	user = await connectTestUser("owner@example.com");
	PREFIX = `org:${user.orgId}:user:${user.userId}:note:`;
});

const PROTOCOL_VERSION = "2026-07-28";

// Only the parts of the JSON-RPC reply that these tests check.
const replySchema = z.object({
	id: z.number(),
	result: z.object({
		isError: z.boolean().optional(),
		content: z.array(z.object({ type: z.string(), text: z.string() })),
		structuredContent: z.record(z.string(), z.unknown()).optional(),
	}),
});

// Builds one JSON-RPC request, the way a client sends it.
function mcpRequest(
	id: number,
	method: string,
	params: Record<string, unknown>,
	extraHeaders: Record<string, string> = {},
) {
	return new Request<unknown, IncomingRequestCfProperties>(`${BASE}/mcp`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${user.token}`,
			// A real client always sends Host; the MCP handler checks it on localhost.
			host: new URL(BASE).host,
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"mcp-protocol-version": PROTOCOL_VERSION,
			"mcp-method": method,
			...extraHeaders,
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id,
			method,
			params: {
				...params,
				// There is no handshake: every request says who is calling.
				_meta: {
					"io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
					"io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
					"io.modelcontextprotocol/clientCapabilities": {},
				},
			},
		}),
	});
}

// Sends the request to the Worker and returns the raw HTTP response.
const post = (...args: Parameters<typeof mcpRequest>): Promise<Response> =>
	exports.default.fetch(mcpRequest(...args));

// The server may answer with plain JSON or with one server-sent event.
const parseBody = (body: string): unknown => JSON.parse(body.match(/^data: (.+)$/m)?.[1] ?? body);

// Sends a request that should work and returns the parsed reply.
async function send(...args: Parameters<typeof post>): Promise<unknown> {
	const response = await post(...args);
	const body = await response.text();
	expect(response.status, body).toBe(200);
	return parseBody(body);
}

async function callTool(id: number, name: string, args: Record<string, unknown>) {
	const reply = await send(id, "tools/call", { name, arguments: args }, { "mcp-name": name });
	return replySchema.parse(reply);
}

const textOf = (reply: Awaited<ReturnType<typeof callTool>>) => reply.result.content[0]?.text ?? "";

// Tests use a local copy of KV, never the real store. Empty it so each test starts clean.
beforeEach(async () => {
	const { keys } = await env.NOTES.list();
	await Promise.all(keys.map(({ name }) => env.NOTES.delete(name)));
});

it("saves a note in KV and returns its ID", async () => {
	const reply = await callTool(1, "create_note", {
		title: "Ali at Karachi Foods",
		body: "Wants a price list on Friday.",
		category: "call",
	});
	expect(reply.result.isError).toBeFalsy();

	const { keys } = await env.NOTES.list({ prefix: PREFIX });
	expect(keys).toHaveLength(1);
	const key = keys[0]!.name;
	expect(textOf(reply)).toContain(key.replace(PREFIX, ""));
	expect(await env.NOTES.get(key, "json")).toMatchObject({
		title: "Ali at Karachi Foods",
		body: "Wants a price list on Friday.",
		category: "call",
	});
});

it("uses the general category when none is given", async () => {
	await callTool(1, "create_note", { title: "Office", body: "Buy tea." });
	const reply = await callTool(2, "list_notes", {});
	expect(textOf(reply)).toContain("general");
});

it("refuses a category that is not in the enum and saves nothing", async () => {
	const reply = await callTool(1, "create_note", { title: "Ali", body: "Hi", category: "phone" });
	expect(reply.result.isError).toBe(true);
	// The message names the allowed values, so the model can fix its call.
	expect(textOf(reply)).toContain("follow_up");
	expect((await env.NOTES.list()).keys).toHaveLength(0);
});

it("refuses an empty title", async () => {
	const reply = await callTool(1, "create_note", { title: "   ", body: "Hi" });
	expect(reply.result.isError).toBe(true);
	expect((await env.NOTES.list()).keys).toHaveLength(0);
});

it("lists titles but not the full text", async () => {
	await callTool(1, "create_note", { title: "Ali", body: "SECRET-BODY", category: "meeting" });
	const text = textOf(await callTool(2, "list_notes", {}));
	expect(text).toContain("Ali");
	expect(text).toContain("meeting");
	expect(text).not.toContain("SECRET-BODY");
});

it("lists the newest notes first, one page at a time", async () => {
	for (const title of ["First", "Second", "Third"]) {
		await callTool(1, "create_note", { title, body: "Hi" });
		// IDs are ordered by the millisecond, so keep the notes apart.
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	const page1 = textOf(await callTool(2, "list_notes", { limit: 2 }));
	expect(page1.indexOf("Third")).toBeGreaterThan(-1);
	expect(page1.indexOf("Second")).toBeGreaterThan(page1.indexOf("Third"));
	expect(page1).not.toContain("First");

	const cursor = page1.match(/cursor "([^"]+)"/)?.[1];
	expect(cursor).toBeDefined();
	const page2 = textOf(await callTool(3, "list_notes", { limit: 2, cursor }));
	expect(page2).toContain("First");
	expect(page2).not.toContain("Second");
});

it("says so when there are no notes", async () => {
	expect(textOf(await callTool(1, "list_notes", {}))).toContain("No notes");
});

it("keeps 20 concurrent create_note calls separate", async () => {
	const titles = Array.from({ length: 20 }, (_, i) => `Person-${i}`);
	const replies = await Promise.all(
		titles.map((title, i) => callTool(i, "create_note", { title, body: "Hi" })),
	);
	replies.forEach((reply, i) => {
		expect(reply.id).toBe(i);
		expect(textOf(reply)).toContain(`"${titles[i]}"`);
	});
	expect((await env.NOTES.list()).keys).toHaveLength(20);
});

async function createNote(title: string, body: string): Promise<string> {
	const text = textOf(await callTool(1, "create_note", { title, body }));
	const id = text.match(/ID: (\S+)/)?.[1];
	if (!id) throw new Error(`No ID in: ${text}`);
	return id;
}

// The right shape for an ID, but no note has it.
const UNKNOWN_ID = "0000000000000-abcdef12";

it("returns the full text of one note", async () => {
	const id = await createNote("Ali", "Wants a price list on Friday.");
	await createNote("Sara", "Asked about delivery.");

	const reply = await callTool(2, "get_note", { id });
	expect(reply.result.isError).toBeFalsy();
	expect(textOf(reply)).toContain("Wants a price list on Friday.");
	expect(textOf(reply)).not.toContain("Asked about delivery.");
});

it("deletes only the note with that ID", async () => {
	const ali = await createNote("Ali", "Hi");
	const sara = await createNote("Sara", "Hi");

	const reply = await callTool(2, "delete_note", { id: ali });
	expect(reply.result.isError).toBeFalsy();
	expect(textOf(reply)).toContain("Ali");

	const { keys } = await env.NOTES.list();
	expect(keys.map(({ name }) => name)).toEqual([`${PREFIX}${sara}`]);
});

it.each(["get_note", "delete_note"])("%s returns an error for an unknown ID", async (tool) => {
	await createNote("Ali", "Hi");
	const reply = await callTool(2, tool, { id: UNKNOWN_ID });
	expect(reply.result.isError).toBe(true);
	expect(textOf(reply)).toContain(UNKNOWN_ID);
	// The error names the next step, so the model can recover.
	expect(textOf(reply)).toContain("list_notes");
	expect((await env.NOTES.list()).keys).toHaveLength(1);
});

it.each(["get_note", "delete_note"])("%s refuses a title in place of an ID", async (tool) => {
	await createNote("Ali", "Hi");
	const reply = await callTool(2, tool, { id: "Ali" });
	expect(reply.result.isError).toBe(true);
	expect((await env.NOTES.list()).keys).toHaveLength(1);
});

// The part of the tools/list reply that describes each tool to the host.
const toolListSchema = z.object({
	result: z.object({
		tools: z.array(
			z.object({
				name: z.string(),
				annotations: z.record(z.string(), z.unknown()).optional(),
				outputSchema: z.unknown().optional(),
			}),
		),
	}),
});

it("labels each tool so the host knows which ones change data", async () => {
	const { tools } = toolListSchema.parse(await send(1, "tools/list", {})).result;
	const labels = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]));

	expect(labels).toEqual({
		list_notes: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		get_note: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		create_note: {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: false,
		},
		delete_note: {
			readOnlyHint: false,
			destructiveHint: true,
			idempotentHint: true,
			openWorldHint: false,
		},
		list_company_members: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
	});
	expect(tools.every((tool) => tool.outputSchema !== undefined)).toBe(true);
});

it("returns structured data beside the text from every tool", async () => {
	const created = await callTool(1, "create_note", {
		title: "Ali",
		body: "Wants a price list.",
		category: "call",
	});
	const summary = created.result.structuredContent;
	expect(summary).toEqual({
		id: expect.any(String),
		title: "Ali",
		category: "call",
		created_at: expect.any(String),
	});

	const listed = await callTool(2, "list_notes", {});
	expect(listed.result.structuredContent).toEqual({ notes: [summary] });

	const read = await callTool(3, "get_note", { id: summary?.id });
	expect(read.result.structuredContent).toEqual({ ...summary, body: "Wants a price list." });

	const deleted = await callTool(4, "delete_note", { id: summary?.id });
	expect(deleted.result.structuredContent).toEqual({ id: summary?.id, title: "Ali", deleted: true });

	const empty = await callTool(5, "list_notes", {});
	expect(empty.result.structuredContent).toEqual({ notes: [] });
});

it("returns the next cursor as structured data", async () => {
	await createNote("One", "Hi");
	await createNote("Two", "Hi");
	const page = await callTool(2, "list_notes", { limit: 1 });
	expect(page.result.structuredContent?.next_cursor).toEqual(expect.any(String));
});

it("says how to start again when KV refuses a cursor", async () => {
	await createNote("Ali", "Hi");
	// The real KV throws on a bad cursor, but the local copy may not, so force the failure.
	const list = vi.spyOn(env.NOTES, "list").mockRejectedValueOnce(new Error("KV LIST failed: 400"));
	const reply = await callTool(2, "list_notes", { cursor: "banana" });
	list.mockRestore();
	expect(reply.result.isError).toBe(true);
	expect(textOf(reply)).toContain("without a cursor");
	expect(textOf(reply)).not.toContain("KV LIST failed");
});

it("does not say there are no notes when only the cursor found nothing", async () => {
	const reply = await callTool(2, "list_notes", { cursor: "banana" });
	expect(textOf(reply)).toContain("without a cursor");
	expect(textOf(reply)).not.toContain("No notes found");
});

// Two ways a stored note can be damaged: fields are missing, or it isn't JSON at all.
const DAMAGED = [JSON.stringify({ title: "Half a note" }), "not json"];

it.each(DAMAGED)("still lists the good notes beside a damaged one: %s", async (value) => {
	await createNote("Ali", "Hi");
	await env.NOTES.put(`${PREFIX}${UNKNOWN_ID}`, value);
	const reply = await callTool(2, "list_notes", {});
	expect(reply.result.isError).toBeFalsy();
	expect(textOf(reply)).toContain("Ali");
	expect(textOf(reply)).toContain(UNKNOWN_ID);
	expect(reply.result.structuredContent?.unreadable_ids).toEqual([UNKNOWN_ID]);
});

it.each(DAMAGED)("explains a damaged note, and can still delete it: %s", async (value) => {
	await env.NOTES.put(`${PREFIX}${UNKNOWN_ID}`, value);
	const read = await callTool(1, "get_note", { id: UNKNOWN_ID });
	expect(read.result.isError).toBe(true);
	expect(textOf(read)).toContain("damaged");
	expect(textOf(read)).not.toContain("invalid_type");

	const deleted = await callTool(2, "delete_note", { id: UNKNOWN_ID });
	expect(deleted.result.isError).toBeFalsy();
	expect((await env.NOTES.list()).keys).toHaveLength(0);
});

// --- Resources: the same notes, chosen by the user or the app instead of the model ---

const resourceListSchema = z.object({
	result: z.object({ resources: z.array(z.record(z.string(), z.unknown())) }),
});

async function listResources() {
	return resourceListSchema.parse(await send(1, "resources/list", {})).result.resources;
}

const readResource = (uri: string) => post(1, "resources/read", { uri }, { "mcp-name": uri });

// Reads a resource that should fail, and returns the JSON-RPC error.
async function readResourceError(uri: string) {
	const reply = parseBody(await (await readResource(uri)).text());
	return z.object({ error: z.object({ code: z.number(), message: z.string() }) }).parse(reply).error;
}

it("publishes the note://{id} address pattern", async () => {
	expect(await send(1, "resources/templates/list", {})).toMatchObject({
		result: { resourceTemplates: [{ name: "note", uriTemplate: "note://{id}" }] },
	});
});

it("lists notes as resources, without their full text", async () => {
	const id = await createNote("Ali", "SECRET-BODY");
	const resources = await listResources();
	expect(resources).toEqual([
		expect.objectContaining({ uri: `note://${id}`, title: "Ali", mimeType: "text/plain" }),
	]);
	expect(JSON.stringify(resources)).not.toContain("SECRET-BODY");
});

it("lists only the newest 50, but an older note can still be read", async () => {
	const oldest = await createNote("Oldest", "Still here");
	await new Promise((resolve) => setTimeout(resolve, 5));
	await Promise.all(Array.from({ length: 50 }, (_, i) => createNote(`Note ${i}`, "Hi")));

	const resources = await listResources();
	expect(resources).toHaveLength(50);
	expect(resources.map(({ uri }) => uri)).not.toContain(`note://${oldest}`);
	expect(await (await readResource(`note://${oldest}`)).text()).toContain("Still here");
});

it("reads the full text of one note as a resource", async () => {
	const id = await createNote("Ali", "Wants a price list on Friday.");
	const uri = `note://${id}`;
	const response = await readResource(uri);
	expect(response.status).toBe(200);
	expect(parseBody(await response.text())).toMatchObject({
		result: {
			contents: [
				{
					uri,
					mimeType: "text/plain",
					text: expect.stringContaining("Wants a price list on Friday."),
				},
			],
		},
	});
});

it.each([UNKNOWN_ID, "Ali"])("returns a clear error for a resource that isn't there: %s", async (id) => {
	const error = await readResourceError(`note://${id}`);
	expect(error.code).toBe(-32602);
	expect(error.message).toContain("not found");
});

it("stops serving a note as a resource once it is deleted", async () => {
	const id = await createNote("Ali", "Hi");
	await callTool(2, "delete_note", { id });
	expect(await listResources()).toEqual([]);
	expect((await readResourceError(`note://${id}`)).message).toContain("not found");
});

it.each(DAMAGED)("leaves a damaged note out of the list and explains it on read: %s", async (value) => {
	await createNote("Ali", "Hi");
	await env.NOTES.put(`${PREFIX}${UNKNOWN_ID}`, value);
	expect((await listResources()).map(({ title }) => title)).toEqual(["Ali"]);
	expect((await readResourceError(`note://${UNKNOWN_ID}`)).message).toContain("damaged");
});

// The bell tests call the Worker's code directly. Through exports.default every call is a
// separate request, and the test runtime won't let one test hold a stream that another
// request writes to. The two curl commands against `npm run dev` check that real path.
const postDirect = async (...args: Parameters<typeof mcpRequest>): Promise<Response> =>
	worker.fetch(mcpRequest(...args));

// Opens a listening stream, as a client does, and returns a way to wait for the next message.
async function listen() {
	const response = await postDirect(99, "subscriptions/listen", {
		notifications: { resourcesListChanged: true },
	});
	const reader = response.body!.getReader();
	const nextMethod = async () => {
		const { value } = await reader.read();
		return z.object({ method: z.string() }).parse(parseBody(new TextDecoder().decode(value))).method;
	};
	// The server's first message confirms that the subscription is open.
	expect(await nextMethod()).toBe("notifications/subscriptions/acknowledged");
	return { nextMethod, close: () => reader.cancel() };
}

async function callToolDirect(name: string, args: Record<string, unknown>) {
	const response = await postDirect(1, "tools/call", { name, arguments: args }, { "mcp-name": name });
	return replySchema.parse(parseBody(await response.text()));
}

const LIST_CHANGED = "notifications/resources/list_changed";

it("tells a listening client when a note is created and when it is deleted", async () => {
	const client = await listen();
	const created = await callToolDirect("create_note", { title: "Ali", body: "Hi" });
	expect(await client.nextMethod()).toBe(LIST_CHANGED);
	await callToolDirect("delete_note", { id: created.result.structuredContent?.id });
	expect(await client.nextMethod()).toBe(LIST_CHANGED);
	await client.close();
});

it("stays silent when nothing was deleted", async () => {
	const client = await listen();
	await callToolDirect("delete_note", { id: UNKNOWN_ID });
	const next = client.nextMethod();
	const silent = new Promise((resolve) => setTimeout(() => resolve("silent"), 200));
	expect(await Promise.race([next, silent])).toBe("silent");
	// A real change still arrives, so the silence above was not a broken stream.
	await callToolDirect("create_note", { title: "Ali", body: "Hi" });
	expect(await next).toBe(LIST_CHANGED);
	await client.close();
});

// --- Prompt: a ready-made message the user picks ---

const getPrompt = (args?: Record<string, unknown>) =>
	post(
		1,
		"prompts/get",
		{ name: "summarize_notes", ...(args && { arguments: args }) },
		{ "mcp-name": "summarize_notes" },
	);

const promptSchema = z.object({
	result: z.object({
		messages: z.array(
			z.object({ role: z.string(), content: z.object({ type: z.string(), text: z.string() }) }),
		),
	}),
});

async function promptText(args?: Record<string, unknown>): Promise<string> {
	const reply = promptSchema.parse(parseBody(await (await getPrompt(args)).text()));
	expect(reply.result.messages).toHaveLength(1);
	expect(reply.result.messages[0]!.role).toBe("user");
	return reply.result.messages[0]!.content.text;
}

it("offers one prompt with an optional tag", async () => {
	expect(await send(1, "prompts/list", {})).toMatchObject({
		result: {
			prompts: [{ name: "summarize_notes", arguments: [{ name: "tag", required: false }] }],
		},
	});
});

// Apps differ in how they send a tag the user left empty.
it.each([[undefined], [{}], [{ tag: "" }]])("asks for all notes without a tag: %j", async (args) => {
	const text = await promptText(args);
	expect(text).toContain("all my Stockroom notes");
	// The message names the tools and the resource address, so the model knows how to start.
	expect(text).toContain("list_notes");
	expect(text).toContain("get_note");
	expect(text).toContain("note://");
});

it("asks for one kind of note when a tag is given", async () => {
	const text = await promptText({ tag: "call" });
	expect(text).toContain('"call"');
	expect(text).not.toContain("all my Stockroom notes");
});

it("refuses a tag that isn't a category, and names the ones that are", async () => {
	const body = await (await getPrompt({ tag: "phone" })).text();
	const { error } = z
		.object({ error: z.object({ code: z.number(), message: z.string() }) })
		.parse(parseBody(body));
	expect(error.code).toBe(-32602);
	expect(error.message).toContain("follow_up");
});
