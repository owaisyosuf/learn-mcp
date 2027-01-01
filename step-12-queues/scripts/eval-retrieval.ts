// Measures the policy search with the twelve fixed questions in evals/retrieval.json:
//
//   npm run eval:retrieval            -> the real model (needs the Workers AI token)
//   npm run eval:retrieval -- --test  -> the test embedder, with no network. CI runs this one.
//
// Two numbers. FOUND: the right document and line is among the passages the tool would return.
// ABSTAINED: a question the policies don't answer got no passages. Both matter, because a very
// low threshold finds everything and never abstains, and a very high one does the opposite.
// The run fails when either is below the "minimum" for that model in the file.
//
// It searches with the server's own code, in a real database, as the server's own role. Both
// companies are loaded first, so another company's passage could show up if the filter broke.
// Everything happens in one transaction that is rolled back: nothing stays behind.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Client } from "pg";
import { withDb } from "../src/db.ts";
import { embed, testEmbedder } from "../src/embeddings.ts";
import { embedDocument, saveDocument, splitPolicy } from "../src/policies.ts";
import { type FoundPassage, searchPolicies } from "../src/search.ts";
import { readSetting } from "./settings.ts";
import { workersAi } from "./workers-ai.ts";

interface Question {
	company: "ali" | "hina";
	question: string;
	expect: string; // "discounts.md:4" (document and line), or "abstain"
}
const root = fileURLToPath(new URL("..", import.meta.url).href);
const file = JSON.parse(readFileSync(join(root, "evals", "retrieval.json"), "utf8")) as {
	minimum: Record<string, { found: number; abstained: number }>;
	questions: Question[];
};

const embedder = process.argv.includes("--test") ? testEmbedder : workersAi();
const minimum = file.minimum[embedder.model];
const url = readSetting("CONNECTOR_DATABASE_URL");
if (!url || !minimum) {
	console.error(minimum ? "CONNECTOR_DATABASE_URL is not set in .dev.vars." : `evals/retrieval.json has no minimum for ${embedder.model}.`);
	process.exit(1);
}

const orgOf = (company: string) => `eval-${company}`;
const enter = (db: Client, orgId: string) => db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

const documents = ["ali", "hina"].flatMap((company) => {
	const folder = join(root, "policies", company);
	return readdirSync(folder).filter((name) => name.endsWith(".md")).sort()
		.map((name) => ({ company, document: splitPolicy(name, readFileSync(join(folder, name), "utf8")) }));
});
// The answer key must point at a rule that exists, or a typing mistake there looks like a bad search.
for (const { company, question, expect } of file.questions) {
	const known = documents.some((d) => d.company === company && d.document.passages.some((p) => `${d.document.name}:${p.line}` === expect));
	if (expect !== "abstain" && !known) throw new Error(`"${question}" expects ${expect}, which ${company} doesn't have.`);
}

const passageVectors: number[][][] = [];
for (const { document } of documents) passageVectors.push(await embedDocument(embedder, document));
const questionVectors = await embed(embedder, file.questions.map((q) => q.question));

// Search by words, for comparison: Postgres's own text search, any word of the question.
async function searchByWords(db: Client, orgId: string, question: string): Promise<string[]> {
	const { rows } = await db.query<{ place: string }>(
		`SELECT d.name || ':' || p.line AS place
		 FROM policy_passages p JOIN policy_documents d USING (org_id, document_id)
		 CROSS JOIN LATERAL (
		    SELECT to_tsvector('english', d.title || ' ' || p.content) AS words,
		           replace(plainto_tsquery('english', $2)::text, '&', '|')::tsquery AS query) AS t
		 WHERE p.org_id = $1 AND words @@ query
		 ORDER BY ts_rank(words, query) DESC, 1 LIMIT 3`,
		[orgId, question],
	);
	return rows.map((row) => row.place);
}

interface Result extends Question {
	returned: FoundPassage[]; // what the tool would give
	nearest: FoundPassage[]; // the three nearest, with no threshold
	words: string[];
}
const results = await withDb(url, async (db) => {
	await db.query("BEGIN");
	try {
		for (const [i, { company, document }] of documents.entries()) {
			await enter(db, orgOf(company));
			await saveDocument(db, orgOf(company), "eval", document, passageVectors[i]!, embedder.model);
		}
		const results: Result[] = [];
		for (const [i, q] of file.questions.entries()) {
			const org = orgOf(q.company);
			await enter(db, org);
			const { matches: returned } = await searchPolicies(db, org, questionVectors[i]!, embedder);
			const { matches: nearest } = await searchPolicies(db, org, questionVectors[i]!, { model: embedder.model, threshold: -1 });
			results.push({ ...q, returned, nearest, words: await searchByWords(db, org, q.question) });
		}
		return results;
	} finally {
		await db.query("ROLLBACK").catch(() => {});
	}
});

const place = (p: FoundPassage) => `${p.document}:${p.line}`;
const answered = results.filter((r) => r.expect !== "abstain");
const offTopic = results.filter((r) => r.expect === "abstain");
const passes = (r: Result) => (r.expect === "abstain" ? r.returned.length === 0 : r.returned.some((p) => place(p) === r.expect));

console.log(`${embedder.model}, threshold ${embedder.threshold}\n`);
for (const r of results) {
	console.log(`${passes(r) ? "ok  " : "MISS"} ${r.company.padEnd(4)} ${r.question}`);
	console.log(`       expected ${r.expect}; nearest ${r.nearest.map((p) => `${place(p)} (${p.similarity})`).join(", ")}`);
}

console.log("\nthreshold  found  abstained");
for (let t = 20; t <= 75; t += 5) {
	const found = answered.filter((r) => r.nearest.some((p) => place(p) === r.expect && p.similarity >= t / 100)).length;
	const abstained = offTopic.filter((r) => r.nearest.every((p) => p.similarity < t / 100)).length;
	console.log(`${(t / 100).toFixed(2).padEnd(9)}  ${`${found}/${answered.length}`.padEnd(5)}  ${abstained}/${offTopic.length}`);
}

const byWords = answered.filter((r) => r.words.includes(r.expect)).length;
console.log(`\nby words only: found ${byWords}/${answered.length}, no words matched ${offTopic.filter((r) => r.words.length === 0).length}/${offTopic.length}`);

const found = answered.filter(passes).length;
const abstained = offTopic.filter(passes).length;
console.log(`\nfound in the top three: ${found}/${answered.length} (minimum ${minimum.found})`);
console.log(`abstained correctly:    ${abstained}/${offTopic.length} (minimum ${minimum.abstained})`);
if (found < minimum.found || abstained < minimum.abstained) {
	console.error("\nFAILED: the search got worse.");
	process.exitCode = 1;
}
