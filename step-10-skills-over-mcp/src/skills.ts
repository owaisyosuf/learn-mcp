// The skills this server offers (the Skills over MCP extension). A tool is something the model
// can do; a skill is a written procedure for doing a job well with those tools. The AI app sees
// only names and descriptions first, and loads a skill's text when a job needs it.
//
// The SDK does the protocol: it answers skills/list and skills/get, serves the files through
// resources/read, and checks every entry. We decide two things: which skills this caller may
// see, and who may keep a copy of the answer.
import type { McpServer } from "@modelcontextprotocol/server";
import { type Skill, skillEntry, SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import monthlySalesReview from "../skills/monthly-sales-review/SKILL.md?raw";
import { logDbError } from "./db.ts";
import { getPlaybook, playbookSkill } from "./playbook.ts";
import type { Db } from "./settings.ts";
import type { TenantContext } from "./tenant.ts";

export const MONTHLY_SALES_REVIEW = "skill://monthly-sales-review/SKILL.md";
// One address for every company: it names no company, so there is no other one to guess. Which
// playbook is behind it depends only on who asks.
export const COMPANY_PLAYBOOK = "skill://company-playbook/SKILL.md";

// The same for every company, so it must never hold a company's data. Git on Windows may save
// the file with other line endings; without this, the same text would get another digest there.
const SHARED_SKILLS = new Map([[MONTHLY_SALES_REVIEW, monthlySalesReview.replaceAll("\r\n", "\n")]]);

// Works out the digest from the text, so changed text always means a new digest. That is how
// the AI app notices a new version and asks the user to approve it again.
const entry = (uri: string, text: string): Promise<Skill> => skillEntry(uri.split("/")[2]!, { "SKILL.md": text });

// Everything this caller can list, get or read. The company comes from the tenant context, never
// from the address they asked for.
function skillSource(tenant: TenantContext, db: Db) {
	const playbookText = async () => {
		try {
			const playbook = await getPlaybook(tenant, db);
			return playbook && playbookSkill(playbook);
		} catch (error) {
			logDbError("company-playbook failed", tenant, error);
			// An error, not a list without it: the model would think that there is no playbook.
			throw new Error("The company's playbook could not be loaded right now. Try again in a moment.");
		}
	};
	const textOf = async (uri: string) => SHARED_SKILLS.get(uri) ?? (uri === COMPANY_PLAYBOOK ? await playbookText() : undefined);
	return {
		list: async () => {
			const playbook = await playbookText();
			const offered = [...SHARED_SKILLS, ...(playbook ? [[COMPANY_PLAYBOOK, playbook] as const] : [])];
			return { skills: await Promise.all(offered.map(([uri, text]) => entry(uri, text))) };
		},
		get: async (uri: string) => {
			const text = await textOf(uri);
			return text === undefined ? undefined : entry(uri, text);
		},
		read: async (uri: string) => {
			const text = await textOf(uri);
			return text === undefined ? undefined : { text, mimeType: "text/markdown" };
		},
	};
}

export function registerSkills(server: McpServer, tenant: TenantContext, db: Db): void {
	new SkillsExtension({
		source: skillSource(tenant, db),
		// Private: the list and the playbook belong to the company that asked, so no shared cache may
		// hand them to another. 0: ask again each time, so a new version is seen at once.
		cacheHint: { ttlMs: 0, cacheScope: "private" },
		// A mistake in a skill file is an error in the tests, not a skill that quietly disappears.
		strict: true,
	}).attach(server);
}
