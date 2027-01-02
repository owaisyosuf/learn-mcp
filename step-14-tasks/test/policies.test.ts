// Saving policies and product embeddings in Neon, as the server's own role.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../db/seed-demo.ts";
import { forTenant, withDb } from "../src/db.ts";
import { embed, testEmbedder, toVector } from "../src/embeddings.ts";
import { embedDocument, productsToEmbed, saveDocument, saveProductEmbeddings, splitPolicy } from "../src/policies.ts";
import aliReturns from "../policies/ali/returns.md?raw";
import { connectTestUser, type TestUser } from "./auth-helpers.ts";
import { call, removeCompanies, textOf } from "./mcp-helpers.ts";

const ORG = `test-policies-${crypto.randomUUID()}`;
const OTHER = `test-policies-other-${crypto.randomUUID()}`;
const as = <T>(orgId: string, work: Parameters<typeof forTenant<T>>[1]) =>
	forTenant({ connectionString: env.HYPERDRIVE.connectionString, orgId }, work);

async function save(orgId: string, text: string) {
	const document = splitPolicy("returns.md", text);
	const vectors = await embedDocument(testEmbedder, document);
	await as(orgId, (db) => saveDocument(db, orgId, "test", document, vectors, testEmbedder.model));
}
const rules = (orgId: string) =>
	as(orgId, async (db) => (await db.query<{ line: number; content: string }>("SELECT line, content FROM policy_passages ORDER BY line")).rows);

describe.skipIf(env.OWNER_DATABASE_URL === "")("policies in Neon", () => {
	afterAll(() => removeCompanies([ORG, OTHER]));

	it("a new version replaces the old one completely, for that company only", async () => {
		await save(ORG, "# Returns\n1. Within 7 days.\n2. With the invoice.\n3. Unopened.");
		await save(OTHER, "# Returns\n1. Within 14 days.");
		await save(ORG, "# Returns\n\n1. Within 10 days.");
		expect(await rules(ORG)).toEqual([{ line: 3, content: "Within 10 days." }]);
		expect(await rules(OTHER)).toEqual([{ line: 2, content: "Within 14 days." }]);
	});

	it("the vector index doesn't lose a small company among a big one's passages", async () => {
		// Without this setting the index gives up after its 40 nearest, which can all belong to
		// another company, and the search would answer "not covered" for no reason (0011).
		const { rows } = await withDb(env.HYPERDRIVE.connectionString, (db) => db.query("SELECT current_setting('hnsw.iterative_scan') AS scan"));
		expect(rows).toEqual([{ scan: "strict_order" }]);
	});

	it("the column refuses a vector of another length", async () => {
		const document = splitPolicy("short.md", "1. A rule");
		await expect(as(ORG, (db) => saveDocument(db, ORG, "test", document, [[1, 2, 3]], "test"))).rejects.toThrow("expected 1024 dimensions");
	});

	it("products: every sample has a description, and each is embedded once per model", async () => {
		await withDb(env.OWNER_DATABASE_URL, (db) => copyDemoData(db, ORG));
		const products = await as(ORG, (db) => productsToEmbed(db, ORG, testEmbedder.model));
		expect(products).toHaveLength(11);
		const vectors = await embed(testEmbedder, products.map((p) => p.text));
		await as(ORG, (db) => saveProductEmbeddings(db, ORG, products, vectors, testEmbedder.model));
		expect(await as(ORG, (db) => productsToEmbed(db, ORG, testEmbedder.model))).toEqual([]);
		expect(await as(ORG, (db) => productsToEmbed(db, ORG, "another-model"))).toHaveLength(11);

		// And pgvector finds the nearest one.
		const [question] = await embed(testEmbedder, ["flour for roti"]);
		const nearest = await as(ORG, async (db) =>
			(await db.query<{ name: string }>("SELECT name FROM products ORDER BY description_embedding <=> $1::vector LIMIT 1", [toVector(question!)])).rows,
		);
		expect(nearest).toEqual([{ name: "Chakki Atta 10kg" }]);
	});
});

describe.skipIf(env.OWNER_DATABASE_URL === "")("the policy tools", () => {
	let admin: TestUser;
	const add = (document: string, text: string) => call(admin, "add_policy_document", { document, text });
	const ask = async (question: string) => (await call(admin, "search_sales_policy", { question })).result?.structuredContent;

	beforeAll(async () => {
		admin = await connectTestUser("admin.policies@example.com");
		await add("returns.md", aliReturns);
	});
	afterAll(async () => {
		if (admin) await removeCompanies([admin.orgId]);
	});

	it("cites the document and the line, closest rule first, never more than three", async () => {
		// The rule's own words, because the test embedder compares words, not meaning.
		const answer = await ask("Can opened items be returned if they were damaged or expired?");
		const { passages } = answer as { passages: { document: string; line: number; similarity: number }[] };
		expect(passages[0]).toMatchObject({ document: "returns.md", line: 4 });
		expect(passages.length).toBeLessThanOrEqual(3);
		expect(passages.map((p) => p.similarity)).toEqual(passages.map((p) => p.similarity).sort((a, b) => b - a));
	});

	it("abstains when nothing is close enough, and says what to do", async () => {
		const reply = await call(admin, "search_sales_policy", { question: "Is parking available near the office?" });
		expect(reply.result?.isError).toBeFalsy(); // abstaining is an answer, not a failure
		expect(reply.result?.structuredContent).toMatchObject({ abstained: true, passages: [] });
		expect(textOf(reply)).toContain("don't cover it");
		expect(textOf(reply)).not.toContain("returns.md");
	});

	it("a new version of a document replaces the old rules, and says so", async () => {
		expect((await add("hours.md", "# Hours\n1. Delivery trucks leave at noon.")).result?.structuredContent).toMatchObject({ replaced: false });
		const second = await add("hours.md", "# Hours\n\n1. Delivery trucks leave at sunrise.");
		expect(second.result?.structuredContent).toEqual({
			document: "hours.md", title: "Hours", replaced: true, rules: [{ line: 3, text: "Delivery trucks leave at sunrise." }],
		});
		const answer = JSON.stringify(await ask("When do delivery trucks leave?"));
		expect(answer).toContain("sunrise");
		expect(answer).not.toContain("noon");
	});

	it("refuses documents that are too large or malformed, and saves nothing", async () => {
		const rule = (n: number) => `${n}. Zebra rule.`;
		for (const [document, text, message] of [
			["big.md", `# Big\n1. ${"zebra ".repeat(4000)}`, "too large"],
			["many.md", Array.from({ length: 101 }, (_, i) => rule(i + 1)).join("\n"), "the limit is 100"],
			["long.md", `1. ${"zebra ".repeat(200)}`, "Split it into separate rules"],
			["loose.md", "# Zebra\nZebra text that is no rule.", "line 2 is not a rule"],
			["../secrets", rule(1), "ending in .md"],
		] as const) {
			const reply = await add(document, text);
			expect(reply.result?.isError ?? reply.error !== undefined, document).toBe(true);
			expect(JSON.stringify(reply), document).toContain(message);
		}
		// Only "zebra": in the test embedder, "rule" happens to share a place with a word in returns.md.
		expect(await ask("zebra")).toMatchObject({ abstained: true });
	});
});
