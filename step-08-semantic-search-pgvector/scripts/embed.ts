// Loads a company's policies, and gives its products their embeddings, with the real model:
//
//   npm run embed -- <org ID> <folder> [SETTING_NAME]
//   npm run embed -- demo-stockroom policies/ali
//
// SETTING_NAME is the database that holds the company's rows: DATABASE_URL (dev, the
// default), STEP08_DATABASE_URL (live) or ENTERPRISE_STEP08_DATABASE_URL (live, enterprise).
//
// It needs WORKERS_AI_API_TOKEN and WORKERS_AI_ACCOUNT_ID in .dev.vars
// (scripts/workers-ai.ts).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { inTenant, strictSsl } from "../src/db.ts";
import { embed } from "../src/embeddings.ts";
import { embedDocument, productsToEmbed, saveDocument, saveProductEmbeddings, splitPolicy } from "../src/policies.ts";
import { readSetting } from "./settings.ts";
import { workersAi } from "./workers-ai.ts";

const [orgId, folder, setting = "DATABASE_URL"] = process.argv.slice(2);
const url = readSetting(setting);
if (!orgId || !folder || !url) {
	console.error("Usage: npm run embed -- <org ID> <folder> [SETTING_NAME]");
	console.error(`Needs ${setting} in .dev.vars (see .dev.vars.example).`);
	process.exit(1);
}

const embedder = workersAi();

// All files are read and checked first, so a mistake in one stops the run before anything is saved.
const documents = readdirSync(folder)
	.filter((file) => file.endsWith(".md"))
	.sort()
	.map((file) => splitPolicy(file, readFileSync(join(folder, file), "utf8")));
if (documents.length === 0) throw new Error(`No .md files in ${folder}.`);

const client = new pg.Client({ connectionString: strictSsl(url) });
client.on("error", (error) => console.error(`database connection error: ${error.message}`));
await client.connect();
try {
	// A typing mistake in the org ID, or the wrong database, would save policies nobody ever sees.
	const { products, known } = await inTenant(client, orgId, async (db) => ({
		known: (await db.query("SELECT 1 FROM products WHERE org_id = $1 LIMIT 1", [orgId])).rowCount,
		products: await productsToEmbed(db, orgId, embedder.model),
	}));
	if (!known) throw new Error(`Company ${orgId} has no products in ${new URL(url).host}. Check the org ID and SETTING_NAME, or run db:seed first.`);

	const passages: number[][][] = [];
	for (const document of documents) passages.push(await embedDocument(embedder, document));
	const productVectors = await embed(embedder, products.map((product) => product.text));

	await inTenant(client, orgId, async (db) => {
		for (const [i, document] of documents.entries()) {
			await saveDocument(db, orgId, "npm run embed", document, passages[i]!, embedder.model);
		}
		await saveProductEmbeddings(db, orgId, products, productVectors, embedder.model);
	});
	console.log(`company ${orgId} on ${new URL(url).host}, with ${embedder.model}:`);
	for (const { name, passages } of documents) console.log(`  ${name}: ${passages.length} rules`);
	console.log(`  products: ${products.length} descriptions embedded`);
} finally {
	await client.end();
}
