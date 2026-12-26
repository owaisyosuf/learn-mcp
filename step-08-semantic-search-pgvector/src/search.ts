// Search by meaning, inside one company. The question comes in as an embedding; what goes
// out is the nearest rows, each with a similarity: 1 means the same, near 0 unrelated.
//
// Every query names the company, and runs in the company's own transaction (forTenant), so
// the nearest row of ANOTHER company is not a candidate at all, however well it would fit.
// Rows embedded with a different model are left out: their numbers can't be compared.
import type { Client } from "pg";
import { toVector } from "./embeddings.ts";

export interface FoundPassage {
	document: string;
	line: number;
	text: string;
	similarity: number;
}
export interface FoundProduct {
	name: string;
	category: string;
	description: string;
	list_price: number;
	similarity: number;
}
// searched: was there anything to compare? The nearest row always comes back, however far it
// is, so no row at all means the company has nothing to search yet. That is a different answer
// from "we looked, and nothing fits". (Counting the rows would read all of them, and then the
// index of migration 0011 could never help.)
export interface Found<T> {
	searched: boolean;
	matches: T[];
}

export const MAX_PASSAGES = 3;
export const MAX_PRODUCTS = 5;

// Nothing below the threshold leaves this file. The nearest passage always exists, even for a
// question about parking; handing it over would invite the model to answer from a wrong rule.
const closeEnough = <T extends { similarity: number }>(rows: T[], threshold: number): T[] =>
	rows.filter((row) => row.similarity >= threshold).map((row) => ({ ...row, similarity: Math.round(row.similarity * 100) / 100 }));

export async function searchPolicies(
	db: Client,
	orgId: string,
	question: number[],
	{ model, threshold }: { model: string; threshold: number },
): Promise<Found<FoundPassage>> {
	// <=> is the cosine distance, so 1 - distance is the similarity.
	const { rows } = await db.query<FoundPassage>(
		`SELECT d.name AS document, p.line, p.content AS text,
		        (1 - (p.embedding <=> $2::vector))::float8 AS similarity
		 FROM policy_passages p JOIN policy_documents d USING (org_id, document_id)
		 WHERE p.org_id = $1 AND d.embedded_with = $3
		 ORDER BY p.embedding <=> $2::vector
		 LIMIT $4`,
		[orgId, toVector(question), model, MAX_PASSAGES],
	);
	return { searched: rows.length > 0, matches: closeEnough(rows, threshold) };
}

export async function searchProducts(
	db: Client,
	orgId: string,
	need: number[],
	{ model, threshold }: { model: string; threshold: number },
): Promise<Found<FoundProduct>> {
	const { rows } = await db.query<FoundProduct>(
		`SELECT p.name, c.name AS category, p.description, p.list_price::float8 AS list_price,
		        (1 - (p.description_embedding <=> $2::vector))::float8 AS similarity
		 FROM products p JOIN categories c USING (org_id, category_id)
		 WHERE p.org_id = $1 AND p.embedded_with = $3
		 ORDER BY p.description_embedding <=> $2::vector
		 LIMIT $4`,
		[orgId, toVector(need), model, MAX_PRODUCTS],
	);
	return { searched: rows.length > 0, matches: closeEnough(rows, threshold) };
}
