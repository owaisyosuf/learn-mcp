// The real embedding model, called from your computer over the web. For the scripts only: the
// Worker uses its AI binding. It needs WORKERS_AI_API_TOKEN and WORKERS_AI_ACCOUNT_ID in
// .dev.vars. They are not called CLOUDFLARE_..., because cf would pick that name up and use
// this small token to deploy.
import { type Embedder, type EmbeddingAnswer, MODEL, realEmbedder } from "../src/embeddings.ts";
import { readSetting } from "./settings.ts";

export function workersAi(): Embedder {
	const token = readSetting("WORKERS_AI_API_TOKEN");
	const account = readSetting("WORKERS_AI_ACCOUNT_ID");
	if (!token || !account) {
		console.error("WORKERS_AI_API_TOKEN and WORKERS_AI_ACCOUNT_ID are not set in .dev.vars (see .dev.vars.example).");
		process.exit(1);
	}
	return realEmbedder(async (texts) => {
		const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${MODEL}`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ text: texts }),
			signal: AbortSignal.timeout(60_000),
		});
		const answer = (await response.json()) as { success: boolean; errors?: { message: string }[]; result?: EmbeddingAnswer };
		if (!response.ok || !answer.success || !answer.result) {
			throw new Error(`Workers AI said ${response.status}: ${answer.errors?.map((e) => e.message).join("; ")}`);
		}
		return answer.result;
	});
}
