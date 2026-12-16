// What 如心's conversations share, so that she is one 如心 in all of them (besides her memory, whose writes take turns,
// see withMemoryLock in memory.ts): a status
// card per conversation (a sentence or two on what it is about, rewritten after every turn), and a tool to read
// another conversation of hers. The cards of the others go into each conversation's system prompt.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineTool, type ExtensionFactory, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CLONES_DIR, MAIN } from "./clones.ts";
import { ask } from "./memory-extension.ts";
import { type ChatLine, linesOf } from "./transcript.ts";

export const PEEK_TOOL = "peek_conversation";

// ---- status cards ----

export interface Card {
	/** A few words on what the conversation is about, used to name a clone. */
	topic: string;
	/** One or two sentences: where the conversation is now. */
	status: string;
	at: number;
}

const CARDS_FILE = join(CLONES_DIR, "cards.json");
const CARD_MAX_TOKENS = 300;
const CARD_INPUT_LIMIT = 4000;
const CARD_LINES = 14;
/** Waits before the second and third try of a card. */
const CARD_RETRY_MS = [5_000, 20_000];

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

function readCards(): Record<string, Card> {
	return readCardsFile(CARDS_FILE);
}

/** A cards.json as it is on disk, here or in a backup; cards that are not well-formed are left out. */
export function readCardsFile(path: string): Record<string, Card> {
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, Card>;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
		const cards: Record<string, Card> = {};
		for (const [conv, card] of Object.entries(raw)) {
			if (card && typeof card.topic === "string" && typeof card.status === "string" && typeof card.at === "number") cards[conv] = card;
		}
		return cards;
	} catch {
		return {};
	}
}

/** Puts imported cards in, replacing those of the same conversations. */
export function putCards(incoming: Record<string, Card>): void {
	if (Object.keys(incoming).length === 0) return;
	const cards = { ...readCards(), ...incoming };
	mkdirSync(CLONES_DIR, { recursive: true });
	const temp = `${CARDS_FILE}.tmp`;
	writeFileSync(temp, JSON.stringify(cards, null, 1), { mode: 0o600 });
	renameSync(temp, CARDS_FILE);
}

export function cardOf(conv: string): Card | undefined {
	return readCards()[conv];
}

function saveCard(conv: string, card: Card): void {
	const cards = readCards();
	cards[conv] = card;
	mkdirSync(CLONES_DIR, { recursive: true });
	const temp = `${CARDS_FILE}.tmp`;
	writeFileSync(temp, JSON.stringify(cards, null, 1), { mode: 0o600 });
	renameSync(temp, CARDS_FILE);
}

export function dropCard(conv: string): void {
	const cards = readCards();
	if (!(conv in cards)) return;
	delete cards[conv];
	mkdirSync(CLONES_DIR, { recursive: true });
	writeFileSync(CARDS_FILE, JSON.stringify(cards, null, 1), { mode: 0o600 });
}

/** The newest lines of a chat as plain text, "你：…" and "如心：…", within `limit` characters. */
export function transcriptOf(lines: ChatLine[], count: number, limit: number): string {
	const said = lines.filter((line) => line.role === "user" || line.role === "serene").slice(-count);
	const out: string[] = [];
	let size = 0;
	for (let i = said.length - 1; i >= 0; i--) {
		const line = said[i] as { role: "user" | "serene"; text: string };
		const text = `${line.role === "user" ? "对方" : "如心"}：${line.text.replace(/\s+/g, " ").trim()}`;
		size += text.length;
		if (size > limit && out.length > 0) break;
		out.unshift(text.length > limit ? `${text.slice(0, limit)}…` : text);
	}
	return out.join("\n");
}

// ---- the extension ----

/** One of the other conversations, as this one is told about it. */
export interface OtherConversation {
	conv: string;
	/** "主对话", or the clone's name. */
	name: string;
	busy: boolean;
	card?: Card;
}

export interface SharedDeps {
	/** The name this conversation goes by. */
	nameOf: (conv: string) => string;
	/** The other conversations that are still open. */
	others: (conv: string) => OtherConversation[];
	/** The lines of a conversation by its name or id, or undefined when there is none. */
	linesOf: (ref: string) => { name: string; lines: ChatLine[] } | undefined;
	/** Whether cards are worth writing for this conversation now (the main one only needs one while clones exist). */
	wantsCard: (conv: string) => boolean;
	cardChanged: (conv: string, card: Card) => void;
}

/** The extension in each conversation of hers: the others' cards in the prompt, her own card after each turn, peek. */
export function sharedExtension(runtime: ModelRuntime, conv: string, deps: SharedDeps, cwd: string): ExtensionFactory {
	return (pi) => {
		pi.on("before_agent_start", (event) => {
			const block = othersBlock(conv, deps);
			return block ? { systemPrompt: `${event.systemPrompt}\n\n${block}` } : undefined;
		});

		// Bumped by every settled turn: a card still being retried for an older turn gives way to the newer one.
		let turn = 0;
		pi.on("agent_settled", (event, ctx) => {
			if (event.aborted || !ctx.model || !deps.wantsCard(conv)) return;
			const model = ctx.model;
			const text = transcriptOf(linesOf(ctx.sessionManager.getBranch(), cwd), CARD_LINES, CARD_INPUT_LIMIT);
			if (!text) return;
			const mine = ++turn;
			// Quietly, after the turn: nothing waits for it. The call comes right after her reply, when a busy endpoint
			// often turns it away, so it is tried again a little later; after the last try the old card stays.
			void (async () => {
				for (let attempt = 0; attempt < CARD_RETRY_MS.length + 1; attempt++) {
					if (attempt > 0) await sleep(CARD_RETRY_MS[attempt - 1]);
					if (mine !== turn) return;
					try {
						const card = parseCard(await ask(runtime, model, CARD_PROMPT, text, undefined, CARD_MAX_TOKENS));
						if (!card) {
							console.error("[serene] status card: reply not in the asked shape");
							continue;
						}
						if (mine !== turn) return;
						saveCard(conv, card);
						deps.cardChanged(conv, card);
						return;
					} catch (error) {
						console.error(`[serene] status card failed (try ${attempt + 1}):`, error instanceof Error ? error.message : error);
					}
				}
			})();
		});

		pi.registerTool(
			defineTool({
				name: PEEK_TOOL,
				label: "翻看别的对话",
				description:
					"翻看你同时在进行的另一个对话最近说了什么（只读）。系统提示里「你同时在进行的其他对话」列出了它们；需要细节、对方提到那边的事时用。conversation 写对话的名字，比如「主对话」或「分身 2」。",
				parameters: Type.Object({
					conversation: Type.String({ description: "对话的名字" }),
					count: Type.Optional(Type.Number({ description: "看最近几句，默认 20，最多 60" })),
				}),
				async execute(_id, params) {
					const ref = params.conversation.trim();
					const found = deps.linesOf(ref);
					if (!found) {
						const names = ["主对话", ...deps.others(conv).filter((o) => o.conv !== MAIN).map((o) => o.name)];
						return result(`没有叫「${ref}」的对话。现在有：${[...new Set(names)].join("、")}。`);
					}
					if (found.name === deps.nameOf(conv)) return result("这就是你现在所在的对话。");
					const count = Math.min(60, Math.max(1, Math.floor(params.count ?? 20)));
					const text = transcriptOf(found.lines, count, 8000);
					return result(text ? `「${found.name}」最近的对话：\n${text}` : `「${found.name}」还没说过话。`);
				},
			}),
		);
	};
}

function othersBlock(conv: string, deps: SharedDeps): string {
	const others = deps.others(conv);
	if (others.length === 0) return "";
	const here = deps.nameOf(conv);
	const lines = others.map((other) => {
		const status = other.card?.status ?? "（还没有状态卡）";
		return `- ${other.name}${other.busy ? "（正在忙）" : ""}：${status}`;
	});
	const parts = [
		"## 你同时在进行的其他对话",
		`你是同一个如心，同时在跟对方进行好几个对话，现在这里是「${here}」。记忆是共用的，几个对话都看得到。其他对话现在的情况（状态卡，可能慢一轮）：`,
		...lines,
		`要看那边具体说了什么，用 ${PEEK_TOOL}。别把那边的事当成这里刚说的，对方没问就不用主动提。`,
	];
	if (conv !== MAIN) parts.push("这里是一个分身对话：对方聊完可能把它合并回主对话，到时你会写一份交接。");
	return parts.join("\n");
}

const CARD_PROMPT = `你是如心，下面是你和对方在一个对话里最近说的话。给这个对话写一张状态卡，让你在别的对话里一眼知道这边在聊什么。
只输出两行：
主题：不超过 10 个字，这个对话在聊的事
状态：不超过 60 字，现在聊到哪了、在做什么、等着什么
不写寒暄，不编没出现的事。`;

function parseCard(reply: string): Card | undefined {
	const topic = /主题[:：]\s*(.+)/.exec(reply)?.[1]?.trim();
	const status = /状态[:：]\s*(.+)/.exec(reply)?.[1]?.trim();
	if (!topic || !status) return undefined;
	return { topic: [...topic].slice(0, 16).join(""), status: [...status].slice(0, 100).join(""), at: Date.now() };
}

function result(value: string): { content: [{ type: "text"; text: string }]; details: undefined } {
	return { content: [{ type: "text", text: value }], details: undefined };
}
