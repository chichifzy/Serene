// Direct test of equip_agent: the tool 如心 uses to adjust agents she put together. It must change tools, skills
// and the parallel flag, leave what she did not send alone, and refuse presets and the user's own agents.
// Run: SERENE_HOME=$(mktemp -d) node --experimental-strip-types test/equip-agent.test.ts
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Always isolate fixtures, including when invoked by node --test without SERENE_HOME.
process.env.SERENE_HOME = mkdtempSync(join(tmpdir(), "serene-equip-"));

const { skillToolsExtension } = await import("../src/skill-tools.ts");
const agents = await import("../src/agents.ts");
const skills = await import("../src/skills.ts");

// The extension only calls pi.registerTool; keep the tools by name so they can be run directly.
type Registered = { name: string; execute(_id: string, params: unknown): Promise<{ content: { text: string }[] }> };
const tools = new Map<string, Registered>();
const fakePi = { registerTool: (tool: Registered) => void tools.set(tool.name, tool) };
skillToolsExtension(() => {})(fakePi as never);

async function equip(params: Record<string, unknown>): Promise<string> {
	const tool = tools.get("equip_agent");
	if (!tool) throw new Error("equip_agent is not registered");
	const result = await tool.execute("call", params);
	return result.content.map((part) => part.text).join("");
}

function check(label: string, ok: boolean) {
	console.log(`${ok ? "ok" : "FAIL"}  ${label}`);
	if (!ok) process.exitCode = 1;
}

const by = (name: string) => agents.listAgents().find((agent) => agent.name === name);

// A skill she wrote, and one the user made: equip_agent may only hand out skills that exist, and create_skill
// marks hers so update_skill and delete_skill leave the user's alone.
skills.createSkill("release-check", "发版前检查", "1. 跑测试", "serene");
mkdirSync(join(skills.SKILLS_DIR, "user-made"), { recursive: true });
writeFileSync(join(skills.SKILLS_DIR, "user-made", "SKILL.md"), "---\nname: user-made\ndescription: 用户自己写的\n---\n\n步骤\n");

// 1. She adds bash to a read-only agent she assembled.
agents.saveAgent({ name: "Reviewer", description: "看代码", tools: [], skills: [], mcp: {}, by: "serene" });
let reply = await equip({ agent: "Reviewer", add: [], remove: [], tools: ["bash"] });
check("adds bash", by("Reviewer")?.tools.join() === "bash");
check("reply names the new tool", reply.includes("多了 bash"));
check("adding a tool makes it queue (parallel stays off)", by("Reviewer")?.parallel !== true);

// 2. She sends the full list, so edit without bash drops bash.
reply = await equip({ agent: "Reviewer", add: [], remove: [], tools: ["edit"] });
check("full list replaces the old one", by("Reviewer")?.tools.join() === "edit");
check("reply names what came and went", reply.includes("多了 edit") && reply.includes("去掉了 bash"));

// 3. She leaves tools out: they stay as they are while skills change.
reply = await equip({ agent: "Reviewer", add: ["release-check", "no-such-skill"], remove: [] });
check("tools untouched when not sent", by("Reviewer")?.tools.join() === "edit");
check("existing skill bound", by("Reviewer")?.skills.join() === "release-check");
check("unknown skill refused and reported", reply.includes("no-such-skill"));

// 4. An empty list takes every tool away; parallel, which only a writing agent keeps, goes with it.
await equip({ agent: "Reviewer", add: [], remove: [], tools: ["bash"], parallel: true });
check("a writing agent can be parallel", by("Reviewer")?.parallel === true);
reply = await equip({ agent: "Reviewer", add: [], remove: [], tools: [] });
check("empty list makes it read-only", by("Reviewer")?.tools.length === 0);
check("parallel dropped with the tools", by("Reviewer")?.parallel !== true);

// 5. Parallel asked on a read-only agent is not stored, and the reply says so.
reply = await equip({ agent: "Reviewer", add: [], remove: [], parallel: true });
check("parallel not stored for a read-only agent", by("Reviewer")?.parallel !== true);
check("reply explains why", reply.includes("只读"));

// 6. Presets and the user's own agents are hers to leave alone.
agents.saveAgent({ name: "Mine", description: "我建的", tools: ["bash"], skills: [], mcp: {} });
reply = await equip({ agent: "Mine", add: [], remove: [], tools: [] });
check("the user's agent refused", reply.includes("设置 > 代理") && by("Mine")?.tools.join() === "bash");
reply = await equip({ agent: "Search Agent", add: [], remove: [], tools: ["bash"] });
check("preset refused", reply.includes("设置 > 代理") && by("Search Agent")?.tools.length === 0);
reply = await equip({ agent: "Nobody", add: [], remove: [], tools: ["bash"] });
check("unknown agent reported", reply.includes("没有叫 Nobody"));

// 7. The by: serene mark survives the edit, so 设置 > 代理 still shows it as hers and she can change it again.
check("by: serene kept", by("Reviewer")?.by === "serene");
