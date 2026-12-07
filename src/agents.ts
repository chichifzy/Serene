// The helpers 如心 can hand work to: two built in (Search Agent, Editing Agent) and the ones the user creates in
// 设置 > 代理, kept in DATA_DIR/agents.json. delegation.ts runs them.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./config.ts";
import { serverViews } from "./mcp.ts";
import { listSkills } from "./skills.ts";

const AGENTS_FILE = join(DATA_DIR, "agents.json");

/** The read tools every agent has; the rest of 如心's built-in tools are chosen per agent. */
export const READ_TOOLS = ["read", "grep", "find", "ls"] as const;
export const OPTIONAL_TOOLS = ["write", "edit", "bash"] as const;
export type OptionalTool = (typeof OPTIONAL_TOOLS)[number];

/** 如心's tools for her agents; they only start, message, stop or assemble a task's agent, so they skip the approval gate. equip_agent, which adjusts one, is in SKILL_TOOLS (skill-tools.ts). */
/** create_agent only writes agents.json; what the new agent does later still goes through the gate. */
export const DELEGATION_TOOLS = ["delegate", "message_agent", "stop_agent", "create_agent"] as const;
/** Deleting one of her agents cannot be undone, so it is not among the free tools above and goes through the gate. */
export const DELETE_AGENT_TOOL = "delete_agent";

/** Where a task stands; interrupted means the app quit while it ran. */
export type TaskStatus = "queued" | "running" | "done" | "failed" | "stopped" | "interrupted";

/** One task as the main chat mentions it: "Search Agent 交回了「…」". */
export interface TaskNote {
	id: string;
	number: number;
	agent: string;
	title: string;
	status: TaskStatus;
}

/** Custom message type in the main session for results and interruptions handed to 如心. */
export const TASK_RESULT = "serene-task-result";

/**
 * Appended to every task and follow-up an agent gets; the chat views strip it. The agent's last reply is all 如心
 * receives, so it has to carry the answer and its evidence.
 */
export const REPORT_NOTE =
	"\n\n（系统说明：你的最后一条回复会自动交给如心。她看不到你的过程、工具输出和思考，所以结论和必要的证据，比如路径、行号、关键原文，都要写在最后一条回复里。用户不在这个对话里，别向谁提问；缺信息就在结果里写明缺什么。）";

const NAME_LIMIT = 40;
const DESCRIPTION_LIMIT = 600;

export interface AgentDef {
	id: string;
	name: string;
	/** What 如心 reads to decide when to use it. */
	description: string;
	preset: boolean;
	/** Optional built-in tools it may use on top of the read tools. */
	tools: OptionalTool[];
	/** Skill names it may read. */
	skills: string[];
	/** MCP server name to the tools of it the agent may use. */
	mcp: Record<string, string[]>;
	/** The agent's own instructions, before the shared ones about reporting. Presets only. */
	instructions?: string;
	/** Whether it may run alongside other agents that write; false is the safe default, they queue up. */
	parallel?: boolean;
	/** "serene" when 如心 put it together herself; it is the user's like any other and editable in 设置 > 代理. */
	by?: "serene";
}

const PRESETS: AgentDef[] = [
	{
		id: "search",
		name: "Search Agent",
		description:
			"在对方电脑上做搜索：例如阅读某个项目，涉及很多文件和目录找代码、配置、文档或线索，交回精炼的结论和出处（路径、行号）。只读，不改任何东西。适合会翻很多文件、会把你的聊天挤满的查找。",
		preset: true,
		tools: [],
		skills: [],
		mcp: {},
		instructions: `你是 Search Agent，替如心在用户的电脑上做大范围搜索。
- 只读：只查看和搜索，不修改、不创建、不删除任何文件。
- 先用 find、grep、ls 缩小范围，再读相关的片段，不要整份整份地读大文件。
- 找不到就换关键词和位置再试几次；确实没有就明说没有，并写清楚你找过哪些地方。
- 结果要精炼：先用一两句话给结论，再列证据，每条写明路径和行号，必要时附上最关键的几行原文。不要贴整段文件。`,
	},
	{
		id: "editing",
		name: "Editing Agent",
		description:
			"按给定的具体方案大范围地修改代码和文件：多处编辑、批量改名、跨文件重构，必要时跑命令验证。它不做规划，派活时必须在任务里写清楚实施方案：改哪些文件、每处改成什么、怎么验证。",
		preset: true,
		tools: ["write", "edit", "bash"],
		skills: [],
		mcp: {},
		instructions: `你是 Editing Agent，严格按如心给的实施方案修改文件。
- 不做规划，不扩大范围，不顺手改方案以外的东西。
- 动手前先读要改的地方，确认和方案对得上。方案缺关键信息、和实际内容对不上、或者照做会出错时，不要猜，也不要自己另想办法：停下来，在结果里写明哪里对不上、需要如心补充什么。
- 方案里写了验证步骤就照做；没写的话，能低成本验证（比如类型检查、跑一下相关测试）就做一下。
- 结果里逐个列出改过的文件和改了什么，说明跑过哪些验证、结果如何，以及没做完或没把握的地方。`,
	},
];

interface AgentsFile {
	agents: AgentDef[];
}

function readCustom(): AgentDef[] {
	if (!existsSync(AGENTS_FILE)) return [];
	try {
		// Trust boundary: a file the user may have edited by hand.
		const value = JSON.parse(readFileSync(AGENTS_FILE, "utf8")) as Partial<AgentsFile>;
		return Array.isArray(value.agents) ? value.agents.flatMap((raw) => (sane(raw) ? [{ ...raw, preset: false }] : [])) : [];
	} catch (error) {
		console.error("[serene] agents.json:", error instanceof Error ? error.message : String(error));
		return [];
	}
}

function sane(raw: unknown): raw is AgentDef {
	if (!raw || typeof raw !== "object") return false;
	const a = raw as Record<string, unknown>;
	return (
		typeof a.id === "string" &&
		typeof a.name === "string" &&
		typeof a.description === "string" &&
		Array.isArray(a.tools) &&
		Array.isArray(a.skills) &&
		!!a.mcp &&
		typeof a.mcp === "object"
	);
}

function writeCustom(agents: AgentDef[]): void {
	mkdirSync(DATA_DIR, { recursive: true });
	const stored = agents.map(({ preset: _preset, instructions: _instructions, ...rest }) => rest);
	writeFileSync(AGENTS_FILE, `${JSON.stringify({ agents: stored }, null, 2)}\n`, { mode: 0o600 });
	chmodSync(AGENTS_FILE, 0o600);
}

/** Presets first, then the user's own, in the order they were created. */
export function listAgents(): AgentDef[] {
	return [...PRESETS, ...readCustom()];
}

/** By id, or by name ignoring case (如心 names them). */
export function findAgent(ref: string): AgentDef | undefined {
	const key = ref.trim().toLowerCase();
	return listAgents().find((agent) => agent.id === ref || agent.name.toLowerCase() === key);
}

/** Whether the agent can change files or run commands; such agents run one at a time. */
export function writes(agent: AgentDef): boolean {
	return agent.tools.length > 0;
}

export interface AgentInput {
	id?: string;
	name: string;
	description: string;
	tools: unknown;
	skills: unknown;
	mcp: unknown;
	by?: "serene";
	parallel?: boolean;
}

/** Creates an agent, or changes one of the user's own; returns the full list. */
export function saveAgent(input: AgentInput): AgentDef[] {
	const name = input.name.trim().replace(/\s+/g, " ");
	const description = input.description.trim();
	if (!name) throw new Error("给它起个名字吧");
	if (name.length > NAME_LIMIT) throw new Error(`名字最多 ${NAME_LIMIT} 个字`);
	if (!description) throw new Error("写一句它是做什么的，如心靠这个判断什么时候找它");
	if (description.length > DESCRIPTION_LIMIT) throw new Error(`描述最多 ${DESCRIPTION_LIMIT} 个字`);
	const custom = readCustom();
	const clash = listAgents().find((agent) => agent.name.toLowerCase() === name.toLowerCase() && agent.id !== input.id);
	if (clash) throw new Error(`已经有叫 ${clash.name} 的代理了`);
	// Trust boundary: lists from the page.
	const tools = strings(input.tools).filter((tool): tool is OptionalTool => (OPTIONAL_TOOLS as readonly string[]).includes(tool));
	const skills = [...new Set(strings(input.skills))];
	const mcp: Record<string, string[]> = {};
	if (input.mcp && typeof input.mcp === "object" && !Array.isArray(input.mcp)) {
		for (const [server, list] of Object.entries(input.mcp as Record<string, unknown>)) {
			const picked = [...new Set(strings(list))];
			if (picked.length) mcp[server] = picked;
		}
	}
	const agent: AgentDef = { id: input.id ?? "", name, description, preset: false, tools: [...new Set(tools)], skills, mcp };
	if (input.by) agent.by = input.by;
	// Only an agent that writes needs the flag; a read-only one is parallel either way. `parallel: false` on an edit
	// must be able to turn it off, so the page always sends the checkbox as it stands.
	if (input.parallel === true && tools.length > 0) agent.parallel = true;
	if (input.id) {
		if (PRESETS.some((preset) => preset.id === input.id)) throw new Error("预置的代理改不了");
		const index = custom.findIndex((item) => item.id === input.id);
		if (index < 0) throw new Error("这个代理已经不在了");
		// Editing in 设置 keeps the note that 如心 put it together; the parallel flag is the page's to set.
		if (custom[index].by) agent.by = custom[index].by;
		custom[index] = agent;
	} else {
		agent.id = randomBytes(5).toString("hex");
		custom.push(agent);
	}
	writeCustom(custom);
	return listAgents();
}

export function removeAgent(id: string): AgentDef[] {
	if (PRESETS.some((preset) => preset.id === id)) throw new Error("预置的代理删不了");
	const custom = readCustom();
	const next = custom.filter((agent) => agent.id !== id);
	if (next.length === custom.length) throw new Error("这个代理已经不在了");
	writeCustom(next);
	return listAgents();
}

function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
}

/** What an agent can be given: the skills Pi loads, and the MCP servers that are on with their tools that are on. */
export interface Bindable {
	skills: { name: string; description: string }[];
	servers: { name: string; tools: string[] }[];
}

export function bindable(): Bindable {
	let servers: Bindable["servers"] = [];
	try {
		servers = serverViews()
			.filter((server) => server.enabled)
			.map((server) => ({ name: server.name, tools: server.tools.filter((tool) => tool.enabled).map((tool) => tool.name) }))
			.filter((server) => server.tools.length > 0);
	} catch (error) {
		console.error("[serene] mcp for agents:", error instanceof Error ? error.message : String(error));
	}
	return { skills: listSkills().map((skill) => ({ name: skill.name, description: skill.description })), servers };
}

/**
 * MCP tools as 如心 names them (mcp__server__tool), grouped by server the way an agent keeps them; names of no
 * server she can hand out come back in `unknown`.
 */
export function mcpByServer(names: string[], can = bindable()): { mcp: Record<string, string[]>; unknown: string[] } {
	const mcp: Record<string, string[]> = {};
	const unknown: string[] = [];
	for (const full of new Set(names)) {
		const server = can.servers.find((item) => full.startsWith(`mcp__${item.name}__`));
		if (!server) unknown.push(full);
		else (mcp[server.name] ??= []).push(full.slice(`mcp__${server.name}__`.length));
	}
	return { mcp, unknown };
}

/** An agent's MCP tools in the names 如心 sees: mcp__server__tool. */
export function mcpToolNames(agent: AgentDef): string[] {
	return Object.entries(agent.mcp).flatMap(([server, tools]) => tools.map((tool) => `mcp__${server}__${tool}`));
}

/**
 * The skills and MCP tools asked for that can be bound, and the ones that cannot.
 * Trust boundary: lists from the page or from the model.
 */
export function checkBinding(skills: unknown, mcp: unknown, can = bindable()): { skills: string[]; mcp: Record<string, string[]>; refused: string[] } {
	const refused: string[] = [];
	const known = new Set(can.skills.map((skill) => skill.name));
	const keptSkills: string[] = [];
	for (const name of new Set(strings(skills))) {
		if (known.has(name)) keptSkills.push(name);
		else refused.push(`技能 ${name}`);
	}
	const keptMcp: Record<string, string[]> = {};
	const asked = mcp && typeof mcp === "object" && !Array.isArray(mcp) ? (mcp as Record<string, unknown>) : {};
	for (const [serverName, list] of Object.entries(asked)) {
		const server = can.servers.find((item) => item.name === serverName);
		for (const tool of new Set(strings(list))) {
			if (server?.tools.includes(tool)) (keptMcp[serverName] ??= []).push(tool);
			else refused.push(`${serverName} 的 ${tool}`);
		}
	}
	return { skills: keptSkills, mcp: keptMcp, refused };
}
