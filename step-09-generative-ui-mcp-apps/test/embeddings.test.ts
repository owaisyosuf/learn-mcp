// The embedder and the splitter, without a database or a network.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DIMENSIONS, embed, type Embedder, MODEL, realEmbedder, testEmbedder, workerEmbedder } from "../src/embeddings.ts";
import { splitPolicy } from "../src/policies.ts";
import aliDiscounts from "../policies/ali/discounts.md?raw";

const answers = (vectors: unknown): Embedder => ({ model: "broken", threshold: 0, embed: async () => vectors as number[][] });
const good = new Array<number>(DIMENSIONS).fill(0.5);
// Both lists have length 1, so this is the cosine similarity: 1 is the same, 0 is unrelated.
const similarity = (a: number[], b: number[]) => a.reduce((sum, n, i) => sum + n * b[i]!, 0);

describe("embed", () => {
	it("fails loudly on a vector of the wrong length, a missing one, or one that holds no number", async () => {
		await expect(embed(answers([good.slice(1)]), ["a"])).rejects.toThrow("1023 numbers, not 1024");
		await expect(embed(answers([good]), ["a", "b"])).rejects.toThrow("1 vectors for 2 texts");
		await expect(embed(answers(undefined), ["a"])).rejects.toThrow("no vectors for 1 texts");
		await expect(embed(answers([[NaN, ...good.slice(1)]]), ["a"])).rejects.toThrow("not 1024");
		await expect(embed(answers([good]), [" "])).rejects.toThrow("empty text");
		expect(await embed(answers([good]), ["a"])).toEqual([good]);
	});

	it("sends the real model at most 100 texts at a time, and keeps their order", async () => {
		const sizes: number[] = [];
		const model = realEmbedder(async (texts) => {
			sizes.push(texts.length);
			return { data: texts.map((text) => [Number(text), ...good.slice(1)]) };
		});
		const vectors = await embed(model, Array.from({ length: 250 }, (_, i) => String(i)));
		expect(sizes).toEqual([100, 100, 50]);
		expect(vectors.map((vector) => vector[0])).toEqual(Array.from({ length: 250 }, (_, i) => i));
		expect(model.model).toBe(MODEL);
	});

	it("never uses the real model in tests, and refuses a setting it doesn't know", () => {
		expect(workerEmbedder(env)).toBe(testEmbedder);
		expect(() => workerEmbedder({ AI: env.AI, EMBEDDINGS: "tset" } as unknown as Env)).toThrow("Unknown EMBEDDINGS");
	});
});

describe("the test embedder", () => {
	it("gives the same text the same 1,024 numbers, and never a list of zeros", async () => {
		const [first, again, nothing] = await embed(testEmbedder, ["Opened items", "Opened items", "is it?"]);
		expect(first).toEqual(again);
		expect(similarity(nothing!, nothing!)).toBeCloseTo(1);
	});

	it("puts a question nearer to its rule than to another", async () => {
		const [question, returns, credit] = await embed(testEmbedder, [
			"can I bring back an opened box?",
			"Opened items cannot be returned.",
			"Payment is due in 15 days.",
		]);
		expect(similarity(question!, returns!)).toBeGreaterThan(0.3);
		expect(similarity(question!, credit!)).toBeLessThan(0.1);
	});
});

describe("splitPolicy", () => {
	it("makes one passage per rule, with the line a person would look at", () => {
		const { title, passages } = splitPolicy("discounts.md", aliDiscounts);
		expect(title).toBe("Discounts");
		expect(passages.map((p) => p.line)).toEqual([3, 4, 5, 6]);
		expect(passages[0]!.content).toBe("The largest discount a salesperson may give on any order is 10%.");
	});

	it("joins a rule that goes on over the next line, also with Windows line ends", () => {
		expect(splitPolicy("a.md", "# A\r\n- One rule\r\n  goes on.\r\n\r\n2) Two").passages).toEqual([
			{ line: 2, content: "One rule goes on." },
			{ line: 5, content: "Two" },
		]);
	});

	it("refuses text that is no rule, instead of losing it", () => {
		expect(() => splitPolicy("a.md", "# A\n1. One\n\nNo refunds on Fridays.")).toThrow("a.md, line 4 is not a rule");
		expect(() => splitPolicy("a.md", "# Only a title")).toThrow("no rules");
	});
});
