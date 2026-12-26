// Company policies: cutting a document into passages, and saving it with its embeddings.
// Used by the Worker and by `npm run embed`.
import type { Client } from "pg";
import { embed, type Embedder, toVector } from "./embeddings.ts";

export interface Passage {
	line: number; // where the rule starts in the document, counted from 1
	content: string;
}
export interface PolicyDocument {
	name: string; // what a citation says: returns.md
	title: string;
	passages: Passage[];
}

// A mistake in the document, in words the person who sent it can act on.
export class PolicyProblem extends Error {}

export const MAX_TEXT = 20_000; // characters in one document, about 10 pages
const MAX_RULES = 100;
const MAX_RULE_LENGTH = 1_000;

const RULE = /^\s*(?:\d+[.)]|[-*])\s+(.*\S)\s*$/;
const HEADING = /^\s*#+\s+(.*\S)\s*$/;

// One passage per rule. A passage with three rules in it matches three kinds of question
// badly, and its citation points at nothing in particular.
//
// A rule starts with "1." or "-", and may go on over the next lines until an empty line. Text
// that is no rule is an error, because skipping it would lose a policy without telling anyone.
export function splitPolicy(name: string, text: string): PolicyDocument {
	let title = "";
	const passages: Passage[] = [];
	let open = false; // is the last rule still going on?
	for (const [i, line] of text.split(/\r?\n/).entries()) {
		const heading = line.match(HEADING)?.[1];
		const rule = line.match(RULE)?.[1];
		if (line.trim() === "") open = false;
		else if (heading) {
			title ||= heading;
			open = false;
		} else if (rule) {
			passages.push({ line: i + 1, content: rule });
			open = true;
		} else if (open) passages.at(-1)!.content += ` ${line.trim()}`;
		else throw new PolicyProblem(`${name}, line ${i + 1} is not a rule. Start each rule with a number and a dot, like "1. ".`);
	}
	if (passages.length === 0) throw new PolicyProblem(`${name} has no rules. Start each rule with a number and a dot, like "1. ".`);
	if (passages.length > MAX_RULES) {
		throw new PolicyProblem(`${name} has ${passages.length} rules, and the limit is ${MAX_RULES}. Split it into two documents.`);
	}
	const long = passages.find(({ content }) => content.length > MAX_RULE_LENGTH);
	if (long) throw new PolicyProblem(`${name}, line ${long.line} is longer than ${MAX_RULE_LENGTH} characters. Split it into separate rules.`);
	return { name, title: title || name, passages };
}

// The numbers for each passage. The title goes along, because "Refunds are given within 3
// days" says more next to "Returns". Do this BEFORE opening a transaction: the model
// is far away, and a transaction shouldn't stay open while we wait for it.
export const embedDocument = (embedder: Embedder, document: PolicyDocument): Promise<number[][]> =>
	embed(embedder, document.passages.map(({ content }) => `${document.title}: ${content}`));

// Saves a document, in place of the version with the same name. Call it inside the
// company's transaction (forTenant), so a search sees the old rules or the new ones, never half.
// Says whether there was an older version.
export async function saveDocument(
	db: Client,
	orgId: string,
	userId: string,
	document: PolicyDocument,
	embeddings: number[][],
	model: string,
): Promise<{ replaced: boolean }> {
	if (embeddings.length !== document.passages.length) throw new Error("Every passage needs its own embedding.");
	const { rows } = await db.query<{ document_id: string }>(
		`INSERT INTO policy_documents (org_id, name, title, embedded_with, updated_by)
		 VALUES ($1, $2, $3, $4, $5)
		 ON CONFLICT (org_id, name) DO UPDATE
		 SET title = excluded.title, embedded_with = excluded.embedded_with, updated_by = excluded.updated_by, updated_at = now()
		 RETURNING document_id`,
		[orgId, document.name, document.title, model, userId],
	);
	const id = rows[0]!.document_id;
	const old = await db.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [orgId, id]);
	await db.query(
		`INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
		 SELECT $1, $2, p.line, p.content, p.embedding::vector
		 FROM unnest($3::int[], $4::text[], $5::text[]) AS p (line, content, embedding)`,
		[orgId, id, document.passages.map((p) => p.line), document.passages.map((p) => p.content), embeddings.map(toVector)],
	);
	return { replaced: Boolean(old.rowCount) };
}

// The products whose description has no embedding yet, or one from another model.
export async function productsToEmbed(db: Client, orgId: string, model: string): Promise<{ id: string; text: string }[]> {
	const { rows } = await db.query<{ id: string; text: string }>(
		`SELECT product_id AS id, name || ': ' || description AS text FROM products
		 WHERE org_id = $1 AND description IS NOT NULL AND embedded_with IS DISTINCT FROM $2
		 ORDER BY product_id`,
		[orgId, model],
	);
	return rows;
}

export async function saveProductEmbeddings(
	db: Client,
	orgId: string,
	products: { id: string; text: string }[],
	embeddings: number[][],
	model: string,
): Promise<void> {
	await db.query(
		// The description is compared again, in case somebody changed it while the model was working.
		`UPDATE products AS p SET description_embedding = e.embedding::vector, embedded_with = $5
		 FROM unnest($2::bigint[], $3::text[], $4::text[]) AS e (id, text, embedding)
		 WHERE p.org_id = $1 AND p.product_id = e.id AND p.name || ': ' || p.description = e.text`,
		[orgId, products.map((p) => p.id), products.map((p) => p.text), embeddings.map(toVector), model],
	);
}
