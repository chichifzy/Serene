// The one-line notes in the chat for what 如心 did with a tool: "如心 读取了 notes.md", "如心 查看了目录 ~/Desktop".
import { basename } from "node:path";
import { resolveToolPath, shortPath } from "./changes.ts";
import { ASK_TOOL } from "./ask.ts";
import { OFFER_TOOL } from "./mcp.ts";
import { MEMORY_TOOLS } from "./memory-extension.ts";
import { skillNameAt } from "./skills.ts";

/** One note: the page shows "如心 {verb} {target}"; consecutive notes with the same verb join into one line. */
export interface Action {
	verb: string;
	target: string;
	/** The full path or command, shown on hover. */
	detail?: string;
	/** A command that ran and failed: the line says 没成功 instead of reading as if it worked. */
	failed?: boolean;
}

/** Tools that are part of her thinking or only route to other tools; they get no note. */
const QUIET_TOOLS = new Set<string>(["codemode", "tool_search", OFFER_TOOL, ASK_TOOL, ...MEMORY_TOOLS, "bash", "bash_status", "extend_bash"]);
const COMMAND_LIMIT = 60;

/** The note for a tool call that ran, or undefined for tools that stay quiet. `args` come from the model. */
export function actionOf(toolName: string, args: unknown, cwd: string): Action | undefined {
	if (QUIET_TOOLS.has(toolName)) return undefined;
	const input = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
	const text = (key: string) => (typeof input[key] === "string" ? (input[key] as string) : undefined);
	const place = (key: string) => {
		const full = resolveToolPath(text(key) ?? ".", cwd);
		return { target: shortPath(full), detail: full };
	};
	const file = (verb: string) => {
		const path = text("path");
		if (!path) return { verb, target: "一个文件" };
		const full = resolveToolPath(path, cwd);
		return { verb, target: basename(full), detail: shortPath(full) };
	};
	switch (toolName) {
		case "read": {
			// Reading a SKILL.md is how she loads a skill's instructions.
			const path = text("path");
			if (path && basename(path) === "SKILL.md") {
				const full = resolveToolPath(path, cwd);
				return { verb: "阅读了", target: `${skillNameAt(full)} 技能说明`, detail: shortPath(full) };
			}
			return file("读取了");
		}
		case "edit":
			return file("修改了");
		case "write":
			return file("写入了");
		case "ls":
			return { verb: "查看了目录", ...place("path") };
		case "find": {
			const { target, detail } = place("path");
			return { verb: "找了文件", target: `${target} 里的 ${text("pattern") ?? "文件"}`, detail };
		}
		case "grep": {
			const { target, detail } = place("path");
			return { verb: "搜索了", target: `${target} 里的「${text("pattern") ?? ""}」`, detail };
		}
		// bash shows its own card in the chat (bash.ts); bash_status and extend_bash stay quiet like the memory tools.
		// 如心 handing work to her agents: "如心 派给了 Search Agent「查引用」".
		case "delegate":
			return { verb: "派给了", target: `${text("agent") ?? "代理"}「${text("title") ?? "一件事"}」`, detail: text("task") };
		case "create_agent":
			return { verb: "招募了", target: text("name") ?? "一个代理", detail: text("description") };
		case "delete_agent":
			return { verb: "删掉了", target: `代理 ${text("agent") ?? ""}`.trim() };
		case "list_mcp_servers":
			return { verb: "看了", target: "MCP 服务" };
		case "message_agent":
			return { verb: "补充给了", target: `任务 #${String(input.task ?? "")}`, detail: text("message") };
		case "stop_agent":
			return { verb: "停下了", target: `任务 #${String(input.task ?? "")}` };
		// Her own skills: "如心 写了技能 weekly-report".
		case "create_skill":
			return { verb: "写了技能", target: text("name") ?? "一个技能", detail: text("description") };
		case "update_skill":
			return { verb: "改了技能", target: text("name") ?? "一个技能" };
		case "delete_skill":
			return { verb: "删了技能", target: text("name") ?? "一个技能" };
		case "equip_agent": {
			// "如心 给 Code Review Agent 配了技能" / "…调整了工具" / "…调整了并行"; the note says what she changed.
			const name = text("agent") ?? "代理";
			const list = (key: string) => (Array.isArray(input[key]) ? (input[key] as unknown[]).length : 0);
			const skills = list("add") + list("remove") > 0;
			const tools = input.tools !== undefined;
			const parallel = input.parallel !== undefined;
			const about = typeof input.description === "string" && input.description.trim() !== "";
			const mcp = input.mcp_tools !== undefined;
			const parts = [about ? "简介" : "", skills ? "技能" : "", tools ? "工具" : "", mcp ? "MCP 工具" : "", parallel ? "并行" : ""].filter(Boolean);
			if (!parts.length) return { verb: "看了", target: name };
			return { verb: "调整了", target: `${name} 的 ${parts.join("、")}` };
		}
		// Her reminders: "如心 创建了 提醒事项", with the what on hover.
		case "set_reminder":
			return { verb: "创建了", target: "提醒事项", detail: text("text") };
		case "update_reminder":
			return { verb: "修改了", target: "提醒事项", detail: text("text") };
		case "list_reminders":
			return { verb: "看了", target: "提醒事项" };
		case "delete_reminder":
			return { verb: "删掉了", target: "提醒事项" };
		case "toggle_reminder":
			return { verb: input.on === true ? "恢复了" : "停用了", target: "提醒事项" };
		default: {
			const mcp = /^mcp__(.+?)__(.+)$/.exec(toolName);
			if (mcp) return { verb: "用了", target: `${mcp[1]} 的 ${mcp[2]}` };
			return { verb: "用了", target: toolName };
		}
	}
}
