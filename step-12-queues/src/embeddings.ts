// Turns text into embeddings: lists of 1,024 numbers that stand for its meaning.
//
// The question and the passages must go through the SAME model. Each model draws its own
// map of meaning, and a place on one map says nothing about a place on another, even when
// both lists have 1,024 numbers. So every embedder has a name, the name is saved with the
// numbers, and a search only compares numbers with the same name.

export const DIMENSIONS = 1024; // vector(1024) in migration 0010
export const MODEL = "@cf/baai/bge-m3";

export interface Embedder {
	model: string;
	// The lowest similarity a search accepts. Each model needs its own: they don't score alike.
	threshold: number;
	embed(texts: string[]): Promise<number[][]>;
}

// The one way to make embeddings. Whatever the embedder is, its answer is checked here: a
// missing or misshapen vector must stop the work, not be saved and give odd results later.
export async function embed(embedder: Embedder, texts: string[]): Promise<number[][]> {
	if (texts.length === 0) return [];
	if (texts.some((text) => text.trim() === "")) throw new Error("Can't embed an empty text.");
	const vectors = await embedder.embed(texts);
	if (!Array.isArray(vectors) || vectors.length !== texts.length) {
		throw new Error(`${embedder.model} returned ${vectors?.length ?? "no"} vectors for ${texts.length} texts.`);
	}
	for (const vector of vectors) {
		if (vector.length !== DIMENSIONS || !vector.every(Number.isFinite)) {
			throw new Error(`${embedder.model} returned a vector of ${vector.length} numbers, not ${DIMENSIONS}.`);
		}
	}
	return vectors;
}

// How pgvector reads a vector in a query parameter: "[0.1,0.2,...]", then ::vector.
export const toVector = (numbers: number[]): string => JSON.stringify(numbers);

// ------------------------------------------------------------ the real model

// The part of Workers AI's answer we use. The same inside the Worker and over its web API.
export interface EmbeddingAnswer {
	data?: number[][];
}

// Workers AI takes at most 100 texts at a time.
const BATCH = 100;

// `run` is how to reach the model: the AI binding in the Worker, a web request in the scripts.
export function realEmbedder(run: (texts: string[]) => Promise<EmbeddingAnswer>): Embedder {
	return {
		model: MODEL,
		// Measured with `npm run eval:retrieval`: questions with an answer score 0.60 or more,
		// questions without one 0.49 or less.
		threshold: 0.55,
		async embed(texts) {
			const vectors: number[][] = [];
			for (let i = 0; i < texts.length; i += BATCH) {
				vectors.push(...((await run(texts.slice(i, i + BATCH))).data ?? []));
			}
			return vectors;
		},
	};
}

// The Worker's embedder. EMBEDDINGS is set in cloudflare.config.ts: "test" for `npm test`,
// and "workers-ai" everywhere else.
export function workerEmbedder(env: Pick<Env, "AI" | "EMBEDDINGS">): Embedder {
	if (env.EMBEDDINGS === "test") return testEmbedder;
	if (env.EMBEDDINGS !== "workers-ai") throw new Error(`Unknown EMBEDDINGS setting: ${env.EMBEDDINGS}`);
	return realEmbedder(async (texts) => (await env.AI.run(MODEL, { text: texts })) as EmbeddingAnswer);
}

// ------------------------------------------------------------ the test embedder

// NOT a model: it knows words, not meaning. The same text always gives the same numbers,
// with no network and no sign-in. It proves the wiring (right company, right line, abstaining).
// How good the search is can only be measured with the real model.
const SAME_MEANING: Record<string, string> = {
	rebate: "discount", off: "discount", cheaper: "discount",
	refund: "return", back: "return", bring: "return",
	broken: "damaged", spoiled: "damaged",
	owe: "credit", loan: "credit", udhaar: "credit",
	unseal: "open",
};
const SKIP = new Set("a an and any are as at be by can do does for from get give has i in is it may my of on or our the to we what when with you".split(" "));

// "discounts", "returned" and "opening" count as "discount", "return" and "open".
const stem = (word: string) => word.replace(/(?<=\w{3})(ing|ed|es|s)$/, "");

export const testEmbedder: Embedder = {
	model: "test-words-v1",
	threshold: 0.2, // measured too; it scores much lower than a real model
	async embed(texts) {
		return texts.map((text) => {
			const vector = new Array<number>(DIMENSIONS).fill(0);
			const words = (text.toLowerCase().match(/[\p{L}\p{N}%]+/gu) ?? []).filter((word) => !SKIP.has(word));
			// Each word has its own place in the list. No words left: one shared place, never all zeros.
			for (const word of words.length ? words : ["(nothing)"]) {
				const key = SAME_MEANING[word] ?? SAME_MEANING[stem(word)] ?? stem(word);
				let place = 0;
				for (const letter of key) place = (place * 31 + letter.codePointAt(0)!) % 1_000_003;
				vector[place % DIMENSIONS]! += 1;
			}
			const length = Math.hypot(...vector);
			return vector.map((n) => n / length);
		});
	},
};
