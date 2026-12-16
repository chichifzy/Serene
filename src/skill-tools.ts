// 如心 writing her own skills: a skill holds the detailed steps of a routine job, so her memory only keeps a line
// pointing at it. She may change every skill in DATA_DIR/skills (the user's and her own) but delete only the ones she
// wrote (metadata.created-by: serene); shared skills of other apps and preset ones stay as they are. Skills land in
// DATA_DIR/skills like the ones made in 设置 > Skill.
import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { checkBinding, findAgent, listAgents, mcpByServer, mcpToolNames, OPTIONAL_TOOLS, saveAgent, type OptionalTool } from "./agents.ts";
import { createSkill, editableSkill, listSkills, readSkill, removeSkill, sereneSkill, skillFile, updateSkill } from "./skills.ts";

export const SKILL_TOOLS = ["create_skill", "update_skill", "delete_skill", "equip_agent"] as const;

/** `reload` makes her session load the changed skills; it waits until her current run is over. */
export function skillToolsExtension(reload: () => void): ExtensionFactory {
	return (pi) => {
		pi.registerTool(
			defineTool({
				name: "create_skill",
				label: "写技能",
				description: `把一套流程化的做法写成你自己的技能。对方要你记住"以后每次这样做"、"按这个流程来"，或者教了你一套有好几步的固定做法时用。
- 详细步骤写进技能；记忆里只记一句摘要，比如"写周报按 weekly-report 技能来"，不要把整套流程写进记忆。
- 技能和代理不一样：技能是做事的步骤说明，代理是帮你干活的助手。别把流程写成代理。
- 创建技能必须用本工具，不要通过 write、edit 或 bash 直接写 SKILL.md；本工具负责元信息校验和所有会话的重新加载。辅助脚本、参考资料可另行写入返回的技能目录。
- 写之前先看「技能」列表里有没有管这件事的，有就用 update_skill 改，别重复写。
- 写好后下一轮起它会出现在你的技能列表里；现在就要照着做，可以直接 read 返回的路径。`,
				parameters: Type.Object({
					name: Type.String({ description: "技能名：小写字母、数字和单个连字符，64 个字符以内，比如 weekly-report" }),
					description: Type.String({
						description: "一句话：它管什么事、什么时候该用它。你以后靠这句话判断要不要读它，所以要写出触发场景。1024 字符以内",
					}),
					body: Type.String({
						description:
							"技能正文，Markdown：目标、前提（要什么材料、在哪）、按顺序编号的步骤、每步的具体做法（路径、命令、格式要求）、什么时候要停下来问对方、交付物的样子。写到换一个不知道前因后果的人也能照做",
					}),
				}),
				async execute(_id, params) {
					try {
						createSkill(params.name.trim(), params.description, params.body, "serene");
					} catch (error) {
						return text(`没写成：${errorText(error)}`);
					}
					reload();
					const folder = sereneSkill(params.name).folder;
					return text(
						`写好了技能 ${params.name.trim()}，在 ${skillFile(folder)}。下一轮起它在你的技能列表里。\n记忆里只记一句摘要指向它就行。要让某个代理按它做事，用 equip_agent 配给代理，或者组装代理时在 skills 里带上它。`,
					);
				},
			}),
		);

		pi.registerTool(
			defineTool({
				name: "update_skill",
				label: "改技能",
				description:
					"改一个技能：对方纠正了流程、加了步骤、换了路径时用。你写的和对方在 设置 > Skill 里建的、传的都能改；标着「来自其他软件」的和预置的改不了。改对方建的之前先说一句要改哪里。先 read 一遍现在的内容，再传完整的新正文，别把原有步骤弄丢。名字不能改。",
				parameters: Type.Object({
					name: Type.String({ description: "技能名" }),
					description: Type.Optional(Type.String({ description: "新的一句话说明；不改就不传" })),
					body: Type.String({ description: "改完后的完整正文，Markdown" }),
				}),
				async execute(_id, params) {
					try {
						const skill = editableSkill(params.name);
						const description = params.description?.trim() || readSkill(skill.folder).description;
						updateSkill(skill.folder, description, params.body);
					} catch (error) {
						return text(`没改成：${errorText(error)}`);
					}
					reload();
					return text(`改好了技能 ${params.name.trim()}。配了它的代理下次干活就按新的来。`);
				},
			}),
		);

		pi.registerTool(
			defineTool({
				name: "delete_skill",
				label: "删技能",
				description:
					"删掉你自己写的技能，收不回。只在对方说这套流程不要了、或者它已经被别的技能取代时用；删之前先跟对方说一句要删哪个。删完把记忆里指向它的那句摘要也改掉。",
				parameters: Type.Object({ name: Type.String({ description: "技能名" }) }),
				async execute(_id, params) {
					const name = params.name.trim();
					try {
						removeSkill(sereneSkill(name).folder);
					} catch (error) {
						return text(`没删成：${errorText(error)}`);
					}
					// Agents that had it keep the name but no longer get it; drop it from the ones she put together.
					const holders = listAgents().filter((agent) => !agent.preset && agent.skills.includes(name));
					for (const agent of holders.filter((item) => item.by === "serene")) {
						saveAgent({ ...agent, skills: agent.skills.filter((skill) => skill !== name) });
					}
					reload();
					const note = holders.length ? `\n这些代理原来配着它，现在用不到了：${holders.map((agent) => agent.name).join("、")}。` : "";
					return text(`删掉了技能 ${name}。记得把记忆里指向它的摘要改掉。${note}`);
				},
			}),
		);

		pi.registerTool(
			defineTool({
				name: "equip_agent",
				label: "调整代理",
				description: `调整你自己组装的代理：改简介、配技能、增减 MCP 工具、开关并行、增减工具。
- 简介：description 传新的完整简介，不传就不动。它的职责变了、派活时要交代的事变了时改。还是几句话的简介，流程写进技能。
- MCP 工具：mcp_tools 传它该有的完整列表（你看到的 mcp__服务名__工具名），不传就不动，传空数组就是都拿掉。和组装时一样按最小权限，只给这类活要用的那几个。
- 配技能：代理要按某套流程干活时，正确做法是把那套流程的技能配给它，而不是把流程写进代理的描述。
- 并行：parallel 传 true 它就能和别的会写文件、跑命令的代理同时干活，false 恢复排队，不传就不动。开之前先跟对方说一声，并想清楚：它会不会跟别的代理同时改同一批文件、共用同一个构建或安装目录？会就别开。对方说"让它跟别的一起跑""别排队了"就开，说"还是排着吧"就关。
- 工具：tools 传它该有的 write、edit、bash 的完整列表，不传就不动。代理说缺工具、或者这类活现在要做组装时没有的事时用。加之前先跟对方说一声，还是按最小权限：只加这次要用的那一个，比如只是要跑测试就只加 bash。它现在没有的，才需要对方点头；拿不准就先问对方。
- 只能改你自己组装的代理；预置的和对方建的，请对方去 设置 > 代理 里改。`,
				parameters: Type.Object({
					agent: Type.String({ description: "代理名称" }),
					add: Type.Array(Type.String(), { description: "要配上的技能名，没有就给空数组" }),
					remove: Type.Array(Type.String(), { description: "要拿掉的技能名，没有就给空数组" }),
					tools: Type.Optional(
						Type.Array(Type.Union(OPTIONAL_TOOLS.map((tool) => Type.Literal(tool))), {
							description: "它该有的工具，完整列表：write 新建或覆盖文件，edit 改文件里的片段，bash 跑命令。不传就不动；传空数组就是都不给",
						}),
					),
					parallel: Type.Optional(Type.Boolean({ description: "开不开并行：true 开、false 关，不传就不动" })),
					description: Type.Optional(Type.String({ description: "新的完整简介，600 字以内；不改就不传" })),
					mcp_tools: Type.Optional(
						Type.Array(Type.String(), { description: "它该有的 MCP 工具完整列表，比如 mcp__lark__list_messages；不传就不动，传空数组就是都拿掉" }),
					),
				}),
				async execute(_id, params) {
					const agent = findAgent(params.agent);
					if (!agent) return text(`没有叫 ${params.agent} 的代理。`);
					if (agent.by !== "serene") return text(`${agent.name} 不是你组装的，调整它请对方去 设置 > 代理 里改。`);
					const known = new Set(listSkills().map((skill) => skill.name));
					const unknown = params.add.filter((name) => !known.has(name));
					const dropped = new Set(params.remove);
					const skills = [...new Set([...agent.skills, ...params.add.filter((name) => known.has(name))])].filter((name) => !dropped.has(name));
					// She did not send it: keep the flag as it is. true sticks only for an agent that writes; a
					// read-only one is parallel either way, so there is nothing to remember.
					const parallel = params.parallel === undefined ? agent.parallel === true : params.parallel === true && agent.tools.length > 0;
					// Tools come as the full list; names that are not optional built-in tools are dropped.
					const tools = params.tools === undefined ? agent.tools : [...new Set(params.tools)];
					// MCP tools come as the full list too, checked against what she can hand out; unknown ones are told back.
					let mcp = agent.mcp;
					let refusedMcp: string[] = [];
					if (params.mcp_tools !== undefined) {
						const asked = mcpByServer(params.mcp_tools);
						const binding = checkBinding([], asked.mcp);
						mcp = binding.mcp;
						refusedMcp = [...asked.unknown, ...binding.refused];
					}
					const description = params.description?.trim() ? params.description : agent.description;
					try {
						saveAgent({ ...agent, description, skills, tools, mcp, parallel });
					} catch (error) {
						return text(`没改成：${errorText(error)}`);
					}
				const now = skills.length ? skills.join("、") : "没有技能";
				const skipped = unknown.length ? `\n这些技能不存在，没配上：${unknown.join("、")}。` : "";
				// What changed in its tools, so she can tell the user; nothing when she did not send the list.
				const before = new Set(agent.tools);
				const after = new Set(tools);
				const gained = tools.filter((tool) => !before.has(tool));
				const lost = agent.tools.filter((tool) => !after.has(tool));
				const toolNote = params.tools === undefined ? "" : [gained.length ? `多了 ${gained.join("、")}` : "", lost.length ? `去掉了 ${lost.join("、")}` : ""].filter(Boolean).join("，");
				const wantsParallel = params.parallel === true && tools.length === 0;
				const parallelNote = wantsParallel ? "\n它是只读的，本来就不用排队，并行开关没存。" : "";
				const parallelState = parallel ? "\n它是并行的，不跟别的写代理排队。" : "";
				const saved = findAgent(agent.id);
				const mcpNow = saved ? mcpToolNames(saved) : [];
				const mcpNote = params.mcp_tools === undefined ? "" : `\nMCP 工具：${mcpNow.length ? mcpNow.join("、") : "没有"}。`;
				const mcpSkipped = refusedMcp.length ? `\n这些 MCP 工具不是你能给的，没配上：${refusedMcp.join("、")}。` : "";
				const descNote = params.description?.trim() ? "\n简介改好了。" : "";
				return text(`${agent.name} 现在配着：${now}。${toolNote ? `\n工具${toolNote}。` : ""}${mcpNote}${descNote}${parallelState}${skipped}${mcpSkipped}${parallelNote}`);
				},
			}),
		);
	};
}

function text(value: string): { content: [{ type: "text"; text: string }]; details: undefined } {
	return { content: [{ type: "text", text: value }], details: undefined };
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
