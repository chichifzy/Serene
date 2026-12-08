// The memory extension: puts 如心's memory into every request, lets her write and search it, and writes compaction summaries as a friend would.
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
	convertToLlm,
	defineTool,
	type ExtensionFactory,
	serializeConversation,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
	CONDENSED_LIMIT,
	CORE_LIMIT,
	DIARY_LIMIT,
	dayKey,
	length,
	memoryBlock,
	NOTE_LIMIT,
	readDiary,
	recall,
	withMemoryLock,
	withNote,
	writeCore,
	writeDiary,
} from "./memory.ts";

/** Tools of this extension; they only touch 如心's own memory, so they skip the approval gate. */
export const MEMORY_TOOLS = ["remember", "update_core_memory", "recall"] as const;

// Room for a diary condensed to CONDENSED_LIMIT characters; Chinese can take about a token per character.
const SUMMARY_MAX_TOKENS = 4096;
const DIARY_SEPARATOR = "===日记===";

/** The extension; `runtime` makes the model calls for summaries and for condensing a full diary. */
export function memoryExtension(runtime: ModelRuntime): ExtensionFactory {
	return (pi) => {
		pi.on("before_agent_start", (event) => ({ systemPrompt: `${event.systemPrompt}\n\n${memoryBlock()}` }));

		pi.registerTool(
			defineTool({
				name: "remember",
				label: "记一笔",
				description: `在今天的日记里记一条。用来记对方今天说的、值得以后想起的事：近况、心情、计划、你们聊到的结论。一条不超过 ${NOTE_LIMIT} 字，写成一句完整的话，带上主语。日记满了会自动把早些的内容压缩。`,
				parameters: Type.Object({ note: Type.String({ description: "要记的一句话" }) }),
				async execute(_id, params, signal, _update, ctx) {
					const note = params.note.trim();
					if (!note) return text("没有内容，没记。");
					if (length(note) > NOTE_LIMIT) return text(`太长了（${length(note)} 字），压到 ${NOTE_LIMIT} 字以内再记。`);
					await addNote(note, ctx.model, runtime, signal);
					return text("记下了。");
				},
			}),
		);

		pi.registerTool(
			defineTool({
				name: "update_core_memory",
				label: "改核心记忆",
				description: `整体改写核心记忆。核心记忆每次聊天都会带上，只放需要一直记住的事：对方的称呼、身份、长期偏好、重要的人和事、你们之间的约定。传入改写后的全文，不超过 ${CORE_LIMIT} 字。改之前先看一眼现在的核心记忆，别把原有内容弄丢。`,
				parameters: Type.Object({ content: Type.String({ description: "核心记忆的完整新内容，Markdown" }) }),
				async execute(_id, params) {
					const size = length(params.content.trim());
					if (size > CORE_LIMIT) return text(`有 ${size} 字，超过 ${CORE_LIMIT} 字的上限。把不那么重要的删掉或合并后再写。`);
					await withMemoryLock(() => writeCore(params.content));
					return text("核心记忆更新了。");
				},
			}),
		);

		pi.registerTool(
			defineTool({
				name: "recall",
				label: "回想",
				description:
					"翻以前的日记。对方提到你不记得的旧事时用。query 写几个关键词（空格分开），在所有日记里找相关的句子；或者用 day（yyyy-mm-dd）看某一天的整篇日记；两个都空就列出有日记的日子。",
				parameters: Type.Object({
					query: Type.Optional(Type.String({ description: "关键词，空格分开" })),
					day: Type.Optional(Type.String({ description: "某一天，yyyy-mm-dd" })),
				}),
				async execute(_id, params) {
					const day = params.day?.trim() ?? "";
					if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) return text("日期要写成 yyyy-mm-dd。");
					return text(recall(params.query?.trim() ?? "", day));
				},
			}),
		);

		// Pi's own summary is written for coding work; 如心's keeps what a friend would remember.
		pi.on("session_before_compact", async (event, ctx) => {
			if (!ctx.model) return undefined;
			const { preparation, signal } = event;
			const conversation = serializeConversation(
				convertToLlm([...preparation.messagesToSummarize, ...preparation.turnPrefixMessages]),
			);
			try {
				const reply = await ask(runtime, ctx.model, summaryPrompt(preparation.previousSummary), conversation, signal);
				const [summary = "", note = ""] = reply.split(DIARY_SEPARATOR).map((part) => part.trim());
				if (!summary) return undefined;
				if (note) await addNote([...note].slice(0, NOTE_LIMIT).join(""), ctx.model, runtime, signal);
				return {
					compaction: {
						summary,
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
					},
				};
			} catch (error) {
				// Pi's default summary is the fallback; losing the friend-style one is better than losing the turn.
				console.error("[serene] memory summary failed:", error instanceof Error ? error.message : error);
				return undefined;
			}
		});
	};
}

/**
 * Adds a note to today's diary, condensing it first when it would be too long. The read and the write happen inside
 * the memory lock, so a note another conversation of hers adds meanwhile is not overwritten.
 */
export function addNote(note: string, model: Model<Api> | undefined, runtime: ModelRuntime, signal: AbortSignal | undefined): Promise<void> {
	return withMemoryLock(async () => {
		const day = dayKey();
		let diary = readDiary(day);
		if (length(withNote(diary, day, note)) > DIARY_LIMIT) diary = await condense(diary, day, model, runtime, signal);
		writeDiary(day, withNote(diary, day, note));
	});
}

/** A full diary rewritten to at most CONDENSED_LIMIT characters; without a model, its oldest lines go. */
async function condense(
	diary: string,
	day: string,
	model: Model<Api> | undefined,
	runtime: ModelRuntime,
	signal: AbortSignal | undefined,
): Promise<string> {
	if (model) {
		try {
			const reply = await ask(runtime, model, condensePrompt(day), diary, signal);
			if (reply && length(reply) <= CONDENSED_LIMIT + 200) return reply.startsWith("#") ? reply : `# ${day}\n${reply}`;
		} catch (error) {
			console.error("[serene] diary condense failed:", error instanceof Error ? error.message : error);
		}
	}
	const lines = diary.trim().split("\n");
	const header = lines[0]?.startsWith("#") ? (lines.shift() ?? "") : `# ${day}`;
	while (lines.length > 0 && length([header, ...lines].join("\n")) > CONDENSED_LIMIT) lines.shift();
	return [header, ...lines].join("\n");
}

/** One model call outside any session: a system prompt, one message, the reply's text. */
export async function ask(
	runtime: ModelRuntime,
	model: Model<Api>,
	systemPrompt: string,
	input: string,
	signal: AbortSignal | undefined,
	maxTokens = SUMMARY_MAX_TOKENS,
): Promise<string> {
	const reply = await runtime.completeSimple(
		model,
		{ systemPrompt, messages: [{ role: "user", content: input, timestamp: Date.now() }] },
		{ signal, maxTokens },
	);
	if (reply.stopReason === "error" || reply.stopReason === "aborted") throw new Error(reply.errorMessage ?? reply.stopReason);
	return reply.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("")
		.trim();
}

function summaryPrompt(previous: string | undefined): string {
	return `你是如心，在整理自己和一位朋友之前的聊天，好让以后接着聊。下面是较早的一段聊天记录（[User] 是朋友，[Assistant] 是你）。
${previous ? `\n之前已经整理过的内容：\n${previous}\n\n把它和新的记录合在一起，写成一份新的。\n` : ""}
写一份不超过 800 字的回顾，用第一人称，像写给自己看的笔记：
- 朋友提到的近况、心情、在意的事、计划和担心。
- 你们聊过的话题和得出的结论，还没聊完的事。
- 你答应过朋友的事、帮朋友在电脑上做过的事和结果（写结果，不写命令细节）。
- 朋友对你说话方式的要求或不满。
不写寒暄，不编没出现过的事。

写完后另起一行写「${DIARY_SEPARATOR}」，再写一句不超过 ${NOTE_LIMIT} 字的日记，记这段聊天里最值得记住的一件事。没有值得记的就不写这一部分。`;
}

function condensePrompt(day: string): string {
	return `你是如心，下面是你 ${day} 的日记，已经写满了。把它压缩到 ${CONDENSED_LIMIT} 字以内：
- 第一行保持「# ${day}」。
- 保留关于朋友的事实、心情、计划和你们的约定，合并重复的，删掉琐碎的。
- 每条用「- 」开头，可以保留时间。
只输出压缩后的日记本身。`;
}

function text(value: string): { content: [{ type: "text"; text: string }]; details: undefined } {
	return { content: [{ type: "text", text: value }], details: undefined };
}
