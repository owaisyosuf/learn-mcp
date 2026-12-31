// An experiment, not a feature: does a search by meaning find product codes?
//
//   npm run try:codes
//
// Stockroom's catalog has no codes today. Here every sample product gets a made-up one, like a
// real distributor's, and three questions ask for a code. Search by meaning (the real model)
// and search by words (Postgres text search) answer the same questions. Nothing is saved.
import { withDb } from "../src/db.ts";
import { embed, toVector } from "../src/embeddings.ts";
import { readSetting } from "./settings.ts";
import { workersAi } from "./workers-ai.ts";

const products = [
	["RC-1052", "Basmati Rice 5kg", "Long-grain fragrant rice for biryani and pulao."],
	["RC-1025", "Sella Rice 5kg", "Parboiled rice whose grains stay separate."],
	["FL-2010", "Chakki Atta 10kg", "Stone-ground whole wheat flour for roti."],
	["OL-3001", "Cooking Oil 1L", "Vegetable oil for frying and everyday cooking."],
	["OL-3010", "Desi Ghee 1kg", "Pure clarified butter for halwa and parathas."],
	["PL-4001", "Daal Chana 1kg", "Split chickpeas for daal and soup."],
	["SP-5200", "Haldi Powder 200g", "Ground turmeric that gives curry its yellow colour."],
	["SP-5020", "Red Chilli Powder 200g", "Hot ground red chilli that makes food spicy."],
	["SG-6001", "Sugar 1kg", "White sugar for tea and desserts."],
	["TE-7500", "Black Tea 500g", "Strong black tea leaves for milky chai."],
	["TE-7050", "Green Tea 100g", "Light green tea without milk."],
].map(([code, name, description]) => ({ code: code!, name: name!, text: `${code} ${name}: ${description}` }));
const questions = [
	["What is the price of RC-1025?", "RC-1025"],
	["Do we sell SP-5020?", "SP-5020"],
	["Show me item TE-7050", "TE-7050"],
] as const;

const url = readSetting("CONNECTOR_DATABASE_URL");
if (!url) throw new Error("CONNECTOR_DATABASE_URL is not set in .dev.vars.");
const model = workersAi();
const vectors = await embed(model, products.map((p) => p.text));
const asked = await embed(model, questions.map(([question]) => question));

await withDb(url, async (db) => {
	for (const [i, [question, code]] of questions.entries()) {
		const params = [products.map((p) => p.code), products.map((p) => p.text), vectors.map(toVector)];
		const meaning = await db.query<{ code: string; similarity: number }>(
			`SELECT code, round((1 - (v::vector <=> $4::vector))::numeric, 2)::float8 AS similarity
			 FROM unnest($1::text[], $2::text[], $3::text[]) AS p (code, text, v) ORDER BY v::vector <=> $4::vector LIMIT 3`,
			[...params, toVector(asked[i]!)],
		);
		const words = await db.query<{ code: string }>(
			`SELECT code FROM unnest($1::text[], $2::text[]) AS p (code, text)
			 WHERE to_tsvector('simple', text) @@ phraseto_tsquery('simple', $3)`,
			[params[0], params[1], code],
		);
		const rank = meaning.rows.findIndex((row) => row.code === code) + 1;
		console.log(`${question}\n  by meaning: ${meaning.rows.map((r) => `${r.code} (${r.similarity})`).join(", ")} -> ${rank ? `place ${rank}` : "NOT in the top three"}`);
		console.log(`  by words:   ${words.rows.map((r) => r.code).join(", ") || "nothing"}`);
	}
});
