// 反问: 如心 asks the user something and waits. The question shows as a message of hers, up to four answers as buttons
// above the input box, which glows until the user answers, by a button or in their own words.
import type { ExtensionFactory, SessionEntry } from "@earendil-works/pi-coding-agent";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const ASK_TOOL = "ask_user";
const MAX_OPTIONS = 4;
const LABEL_LIMIT = 40;

/** An open question as the page shows it: the buttons, at most one of them recommended; no buttons is fine. */
export interface Ask {
	question: string;
	options: { label: string; recommended: boolean }[];
}

/** Registers the tool; `asked` tells the page. */
export function askExtension(asked: (ask: Ask) => void): ExtensionFactory {
	return (pi) => {
		pi.registerTool(
			defineTool({
				name: ASK_TOOL,
				label: "反问",
				description: `问对方一个问题并等他回答。question 会作为你的一条消息显示给对方，所以回复里不用再说一遍。调用后这一轮就停在这里。
- 有几个明确的做法可选时，给 2 到 ${MAX_OPTIONS} 个候选项，对方输入框上方会出现对应的按钮；你倾向的那个可以标成推荐，最多一个。对方也可以不点按钮，自己打字回答。
- 没有标准答案的问题（"你喜欢什么颜色""这周过得怎么样"），不要给候选项。
- 一次只问一件事。`,
				parameters: Type.Object({
					question: Type.String({ description: "要问的话，用你平时聊天的口吻，对方会看到这句" }),
					options: Type.Optional(
						Type.Array(
							Type.Object({
								label: Type.String({ description: `按钮上的字，${LABEL_LIMIT} 字以内，点了就作为对方的回答发给你` }),
								recommended: Type.Optional(Type.Boolean({ description: "是不是你推荐的，最多一个为 true" })),
							}),
							{ maxItems: MAX_OPTIONS, description: "候选项，0 到 4 个；没有标准答案时不给" },
						),
					),
				}),
				async execute(_id, params) {
					const ask = askOf(params);
					if (!ask) return { content: [{ type: "text", text: "问题是空的，没问出去。" }], details: undefined, isError: true };
					if (ask.options.filter((option) => option.recommended).length > 1) {
						return { content: [{ type: "text", text: "推荐最多只能标一个，重新调用一次。" }], details: undefined, isError: true };
					}
					asked(ask);
					const shown = ask.options.length ? "候选项已经出现在对方输入框上方。" : "";
					return {
						content: [{ type: "text", text: `${shown}这一轮到这里，等对方回答，他的下一条消息就是答案。` }],
						details: undefined,
						// Her turn ends here: the answer is the user's next message.
						terminate: true,
					};
				},
			}),
		);
	};
}

/**
 * The question still waiting for an answer: one asked after the user's last message. Read from the session file,
 * so it is still there after a restart. A call that failed asked nothing.
 */
export function pendingAsk(branch: SessionEntry[]): Ask | undefined {
	let pending: Ask | undefined;
	const asked = new Map<string, Ask>();
	for (const entry of branch) {
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "user") {
			pending = undefined;
			asked.clear();
		} else if (message.role === "assistant") {
			for (const part of message.content) {
				if (part.type !== "toolCall" || part.name !== ASK_TOOL) continue;
				const ask = askOf(part.arguments);
				if (ask) asked.set(part.id, ask);
			}
		} else if (message.role === "toolResult" && !message.isError) {
			pending = asked.get(message.toolCallId) ?? pending;
		}
	}
	return pending;
}

/** The question as the page shows it. Trust boundary: the arguments come from the model. */
export function askOf(args: unknown): Ask | undefined {
	const input = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
	const question = typeof input.question === "string" ? input.question.trim() : "";
	if (!question) return undefined;
	const options: Ask["options"] = [];
	const seen = new Set<string>();
	for (const raw of Array.isArray(input.options) ? input.options : []) {
		if (typeof raw !== "object" || raw === null) continue;
		const option = raw as Record<string, unknown>;
		const label = typeof option.label === "string" ? [...option.label.trim()].slice(0, LABEL_LIMIT).join("") : "";
		if (!label || seen.has(label)) continue;
		seen.add(label);
		options.push({ label, recommended: option.recommended === true });
		if (options.length === MAX_OPTIONS) break;
	}
	return { question, options };
}
