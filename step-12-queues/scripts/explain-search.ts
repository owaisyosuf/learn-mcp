// Shows how Postgres finds the nearest passages, small and large, and what a passage costs:
//
//   npm run explain:search
//
// It asks EXPLAIN ANALYZE about the search's own kind of query: once with 12 passages, like a
// company today, and once with 3,000 made-up ones. "Seq Scan" or an ordinary index plus "Sort"
// means every passage of the company was compared. "policy_passages_embedding" means the vector
// index was used. It works on the TEST branch, in a transaction that is rolled back.
import type { Client } from "pg";
import { withDb } from "../src/db.ts";
import { readSetting } from "./settings.ts";

const url = readSetting("CONNECTOR_TEST_DATABASE_URL");
if (!url) throw new Error("CONNECTOR_TEST_DATABASE_URL is not set in .dev.vars.");
const ORG = "explain-search";
const LARGE = 3_000;

const SEARCH = `SELECT p.line, 1 - (p.embedding <=> $2::vector) AS similarity
	FROM policy_passages p JOIN policy_documents d USING (org_id, document_id)
	WHERE p.org_id = $1 AND d.embedded_with = 'random' ORDER BY p.embedding <=> $2::vector LIMIT 3`;

// Random directions stand in for real passages: the plan depends on how many, not on what they say.
const addPassages = (db: Client, from: number, to: number) =>
	db.query(
		`INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
		 SELECT $1, d.document_id, n, 'Rule ' || n,
		        (SELECT array_agg(random() - 0.5) FROM generate_series(1, 1024) WHERE n > 0)::vector
		 FROM policy_documents d, generate_series($2::int, $3::int) AS n WHERE d.org_id = $1`,
		[ORG, from, to],
	);

async function explain(db: Client, label: string): Promise<void> {
	const { rows: [question] } = await db.query<{ v: string }>("SELECT embedding::text AS v FROM policy_passages WHERE org_id = $1 AND line = 1", [ORG]);
	const run = async () => (await db.query<{ "QUERY PLAN": string }>(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${SEARCH}`, [ORG, question!.v])).rows.map((row) => row["QUERY PLAN"]);
	await run(); // the first run also reads from disk; the second is the normal case
	const plan = await run();
	const steps = plan.filter((line) => /Scan|Sort  ?\(|Execution Time/.test(line)).map((line) => line.replace(/<=> '.*?'::vector/g, "<=> question").slice(0, 150));
	console.log(`\n${label}\n${steps.join("\n")}`);
}

await withDb(url, async (db) => {
	await db.query("BEGIN");
	try {
		await db.query("SELECT set_config('app.tenant_id', $1, true)", [ORG]);
		await db.query("INSERT INTO policy_documents (org_id, name, title, embedded_with, updated_by) VALUES ($1, 'x.md', 'x', 'random', 'explain')", [ORG]);
		await addPassages(db, 1, 12);
		await explain(db, "12 passages:");
		await addPassages(db, 13, LARGE);
		await explain(db, `${LARGE} passages:`);
		await db.query("SET LOCAL enable_indexscan = off");
		await explain(db, `${LARGE} passages, with index scans switched off (every passage compared):`);
		const { rows: [size] } = await db.query<{ bytes: number }>("SELECT avg(pg_column_size(embedding))::int AS bytes FROM policy_passages WHERE org_id = $1", [ORG]);
		console.log(`\nOne embedding takes ${size!.bytes} bytes, so 1,000 passages take about ${((size!.bytes * 1000) / 1e6).toFixed(1)} MB, and about as much again in the index.`);
	} finally {
		await db.query("ROLLBACK").catch(() => {});
	}
});
