// The companion: one long-lived Pi session wired to Serene's persona, approval gate and data directory.
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	type AgentSession,
	type AgentSessionEvent,
	convertToLlm,
	createAgentSession,
	serializeConversation,
	type SessionEntry,
	sessionEntryToContextMessages,
	createMcpExtension,
	createToolSearchExtension,
	DefaultResourceLoader,
	detectSupportedImageMimeTypeFromFile,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessageEvent, ImageContent } from "@earendil-works/pi-ai";
import type { ApprovalGate } from "./approval.ts";
import { type Action, actionOf } from "./actions.ts";
import { type Ask, askExtension, pendingAsk } from "./ask.ts";
import { type BashEvents, type BashRun, bashExtension } from "./bash.ts";
import { REPORT_NOTE, TASK_RESULT, type TaskNote } from "./agents.ts";
import { changesExtension, type FileChange } from "./changes.ts";
import { type EditProgress, LiveEdits } from "./live-edit.ts";
import { CLONES_DIR, MAIN } from "./clones.ts";
import { type Connection, DATA_DIR, PROVIDER_ID, SESSIONS_DIR } from "./config.ts";
import { contextTrimExtension, mcpTrimExtension } from "./context-trim.ts";
import { compactionFor, windowFromError } from "./context-window.ts";
import { type Delegation, delegationExtension } from "./delegation.ts";
import { type Failure, readError } from "./errors.ts";
import { focusExtension, type FocusItem, migrateFocusMessages, type ShownFocus, splitAttachments, withAttachments } from "./focus.ts";
import { MCP_LOG, loadedMcpConfig, mcpOfferExtension } from "./mcp.ts";
import { addNote, ask, memoryExtension } from "./memory-extension.ts";
import { NOTE_LIMIT } from "./memory.ts";
import { PEEK_TOOL, type SharedDeps, sharedExtension } from "./shared.ts";
import { personaPrompt } from "./persona.ts";
import { MISSED_REMINDER, remindersExtension } from "./reminders.ts";
import { skillToolsExtension } from "./skill-tools.ts";
import { PRESET_SKILLS_DIR } from "./skills.ts";
import { CLONE_MERGE, type ChatLine, type Handover, joinText, linesOf, type Shown } from "./transcript.ts";

export type { ChatLine } from "./transcript.ts";

/** What the page receives as it happens. */
export type ChatEvent =
	| { type: "busy"; busy: boolean }
	| { type: "delta"; text: string }
	/** Her reply as it stands when the message is whole; `stopped` when the user cut it short. */
	| { type: "reply"; text: string; stopped?: boolean }
	| { type: "activity"; text: string }
	/** A request that failed, read into a card; `text` is the exception as it came, for whoever wants it. */
	| ({ type: "error"; text: string } & Failure)
	/** The run is being tried again after a failure; the page holds its error lines back until it knows how it ends. */
	| { type: "retrying" }
	| { type: "changes"; files: FileChange[] }
	/** A tool call of hers that went through, as one line: "如心 读取了 notes.md". */
	| { type: "action"; action: Action; call?: string }
	/** A write or edit of hers being written right now: "如心 正在修改 notes.md +20 -13", replaced by its action line. */
	| { type: "edit_progress"; progress: EditProgress }
	/** 如心 was asked for something no tool of hers does: the page shows the button that adds one. */
	| { type: "mcp_offer"; what: string }
	/** 如心 asked something and waits: the page shows the answers as buttons and makes the input glow. */
	| { type: "ask"; ask: Ask }
	/** A task of hers ended and its result went to her: "Search Agent 交回了「…」". */
	| { type: "task"; task: TaskNote }
	/** A bash command of hers started, printed more, or ended: the page shows its card and updates it. */
	| { type: "bash"; run: BashRun }
	/** Her reasoning as it streams: the page shows one scrolling line, then "完成了思考" at the end. */
	| { type: "thinking"; phase: "start" | "delta" | "end"; text?: string }
	/** A message of the user's is in the session file now, under `id`: its bubble can take the conversation back. */
	| { type: "user_entry"; id: string; text: string }
	/** A reply of hers is in the session file now, under `id`: a clone can be split off right after it. */
	| { type: "serene_entry"; id: string }
	/** A clone of hers was merged back into this conversation: the page shows its handover as one folded card. */
	| { type: "merge"; handover: Handover };

/** What 如心 is doing right now, as one value: the status line shows exactly this. */
type Activity =
	| { kind: "idle" }
	| { kind: "thinking" }
	| { kind: "typing" }
	| { kind: "tool"; label: string }
	| { kind: "retrying" }
	| { kind: "compacting" };

/** The status line under 如心's name for what she is doing; the page puts 等你点头 above it while an approval is open. */
function statusText(activity: Activity): string {
	switch (activity.kind) {
		case "idle":
			return "在线";
		case "thinking":
			return "思考中…";
		case "typing":
			return "正在输入…";
		case "tool":
			return `${activity.label}…`;
		case "retrying":
			return "网络有点卡，在重试…";
		case "compacting":
			return "在整理之前聊的内容…";
	}
}

const WORK_DIR = homedir();

/**
 * What the server decides for every conversation: where a background command's result goes once it ends (the
 * conversation it started in may have been replaced or merged by then), and how changed skills reach every session.
 */
export interface Router {
	bashDone(conv: string, text: string): void;
	reloadTools(): void;
	/** What a conversation knows of the others: their status cards, and their lines for peek_conversation. */
	shared: SharedDeps;
}
let router: Router = {
	bashDone: () => {},
	reloadTools: () => {},
	shared: { nameOf: () => "主对话", others: () => [], linesOf: () => undefined, wantsCard: () => false, cardChanged: () => {} },
};
export function routeThrough(next: Router): void {
	router = next;
}

/**
 * Where a conversation's session file is: the main one is the most recent file in SESSIONS_DIR (or a new one), a
 * clone's is the file its record names, or a new file in CLONES_DIR.
 */
export function sessionFor(conv: string, file?: string): SessionManager {
	if (conv === MAIN) return SessionManager.continueRecent(WORK_DIR, SESSIONS_DIR);
	if (file) return SessionManager.open(file, CLONES_DIR, WORK_DIR);
	return SessionManager.create(WORK_DIR, CLONES_DIR);
}

/** Opens conversation `conv` on the configured model, in the session `sessionManager` holds. */
export async function openCompanion(
	connection: Connection,
	gate: ApprovalGate,
	emit: (event: ChatEvent) => void,
	/** Called once 如心 is idle after an overflow error named a smaller window than the configured one. */
	learnedWindow: (window: number) => void,
	delegation: Delegation,
	conv: string,
	sessionManager: SessionManager,
): Promise<Companion> {
	const bashEvents: BashEvents = {
		updated: (run) => emit({ type: "bash", run }),
		// Through the server: this session may be gone by the time a background command ends.
		delivered: (text) => router.bashDone(conv, text),
	};
	const modelRuntime = await ModelRuntime.create({
		authPath: join(DATA_DIR, "auth.json"),
		modelsPath: join(DATA_DIR, "models.json"),
	});
	const model = modelRuntime.getModel(PROVIDER_ID, connection.model);
	if (!model) throw new Error(`找不到模型 ${connection.model}`);

	const settingsManager = SettingsManager.create(WORK_DIR, DATA_DIR);
	// Pi's defaults assume a 128k window; a small model needs room for the reply and the summary.
	// applyOverrides() is wiped by every settingsManager.reload(), so wrap the getter instead.
	const fitted = compactionFor(connection.contextWindow);
	const baseCompaction = settingsManager.getCompactionSettings.bind(settingsManager);
	settingsManager.getCompactionSettings = (m) => ({ ...baseCompaction(m), ...fitted });
	const resourceLoader = new DefaultResourceLoader({
		cwd: WORK_DIR,
		agentDir: DATA_DIR,
		settingsManager,
		// After DATA_DIR/skills and ~/.agents/skills, so a skill of the same name there wins over a preset one.
		additionalSkillPaths: [PRESET_SKILLS_DIR],
		// Skills come from DATA_DIR, MCP servers from DATA_DIR/mcp.json (mcp.ts); the model sees them, the user never has to.
		// The changes extension comes right after the gate, so calls the user rejected never reach it.
		extensionFactories: [
			gate.extension("如心", undefined, conv, modelRuntime),
			bashExtension(bashEvents),
			remindersExtension(),
			// Trims her context: old big tool results become placeholders, long MCP results are cut at the tail.
			contextTrimExtension(),
			mcpTrimExtension(),
			// Reloads every conversation of hers, each after its run is over, so a new skill shows up next turn.
			skillToolsExtension(() => router.reloadTools()),
			changesExtension((files) => emit({ type: "changes", files })),
			memoryExtension(modelRuntime),
			// Read on every turn through the router, so a clone opened or merged since shows up at once.
			sharedExtension(modelRuntime, conv, {
				nameOf: (c) => router.shared.nameOf(c),
				others: (c) => router.shared.others(c),
				linesOf: (ref) => router.shared.linesOf(ref),
				wantsCard: (c) => router.shared.wantsCard(c),
				cardChanged: (c, card) => router.shared.cardChanged(c, card),
			}, WORK_DIR),
			focusExtension(conv),
			delegationExtension(delegation, conv === MAIN ? undefined : conv),
			createToolSearchExtension(),
			mcpOfferExtension((what) => emit({ type: "mcp_offer", what })),
			askExtension((ask) => emit({ type: "ask", ask })),
			createMcpExtension({ loadConfig: () => loadedMcpConfig(), logPath: MCP_LOG }),
		],
		// Project instructions in the home directory are written for coding agents, not for 如心.
		noContextFiles: true,
		noPromptTemplates: true,
		systemPromptOverride: () => personaPrompt(),
		appendSystemPromptOverride: () => [],
	});
	await resourceLoader.reload();

	// Before the session builds 如心's context from it, so folders picked the old way leave it at once.
	migrateFocusMessages(conv, sessionManager);
	const { session } = await createAgentSession({
		cwd: WORK_DIR,
		agentDir: DATA_DIR,
		modelRuntime,
		model,
		settingsManager,
		resourceLoader,
		sessionManager,
		// Given here, it wins over the "off" the session file recorded back when the model was not marked as reasoning.
		thinkingLevel: "medium",
		tools: ["+grep", "+find", "+ls"],
	});
	await session.bindExtensions({
		mode: "rpc",
		onError: (error) => console.error(`[serene] extension ${error.extensionPath}: ${error.error}`),
	});
	return new Companion(conv, session, emit, connection.contextWindow, learnedWindow, connection.vision === true);
}

/** A running conversation and the translation of its events into chat events. */
export class Companion {
	/** "main", or the id of the clone this is. */
	readonly conv: string;
	private readonly session: AgentSession;
	private readonly emit: (event: ChatEvent) => void;
	private readonly unsubscribe: () => void;
	private readonly contextWindow: number;
	private readonly learnedWindow: (window: number) => void;
	/** Whether the model takes images: attached pictures then go along with the message itself. */
	private readonly vision: boolean;
	private learned: number | undefined;
	private current: Activity = { kind: "idle" };
	private running = false;
	/** Tools between tool_execution_start and _end, in start order; the newest one names the activity. */
	private readonly tools = new Map<string, { name: string; args: unknown }>();
	/** Live +/- counts of the write and edit calls being written or run. */
	private readonly liveEdits: LiveEdits;
	/** When the reply being streamed first showed text on the page; that is where its line sits in the chat. */
	private firstTextAt: number | undefined;
	/** mcp.json changed and the session has not loaded it yet. */
	private reloadWanted = false;
	private reloading = false;
	/** Settles when a reload in progress is done; a message waits for it, so it never starts a run mid-reload. */
	private reloaded: Promise<void> = Promise.resolve();
	/** Failures of the run in progress, held back while Pi may still be retrying them on its own. */
	private held: string[] = [];

	constructor(
		conv: string,
		session: AgentSession,
		emit: (event: ChatEvent) => void,
		contextWindow: number,
		learnedWindow: (window: number) => void,
		vision: boolean,
	) {
		this.conv = conv;
		this.session = session;
		this.vision = vision;
		this.emit = emit;
		this.contextWindow = contextWindow;
		this.learnedWindow = learnedWindow;
		this.liveEdits = new LiveEdits(WORK_DIR, (progress) => emit({ type: "edit_progress", progress }));
		this.unsubscribe = session.subscribe((event) => this.forward(event));
	}

	/** Whether 如心 is still thinking or working. */
	get busy(): boolean {
		return this.session.isStreaming;
	}

	/**
	 * Whether nothing at all is going on: no run, no compaction or retry, no reload of her tools. Only then can the
	 * conversation be taken back, because anything still running would write into the file being cut.
	 */
	get idle(): boolean {
		return !this.running && !this.reloading && this.session.isIdle;
	}

	/**
	 * Where taking the conversation back to before user message `id` cuts, and what that message said. Undefined when
	 * `id` is not one of the user's messages in the conversation shown. Trust boundary: `id` comes from the page.
	 */
	rewindTarget(id: string): { file: string; text: string; attachments: ShownFocus[] } | undefined {
		const manager = this.session.sessionManager;
		const file = manager.getSessionFile();
		const entry = manager.getBranch().find((item) => item.id === id);
		if (!file || entry?.type !== "message" || entry.message.role !== "user") return undefined;
		const content = entry.message.content;
		const raw = typeof content === "string" ? content : joinText(content);
		return { file, ...splitAttachments(raw.replace(REPORT_NOTE, "")) };
	}

	/** The session file, once anything is in it. */
	get file(): string | undefined {
		return this.session.sessionManager.getSessionFile();
	}

	/** The status line for what she is doing right now. */
	get status(): string {
		return statusText(this.current);
	}

	/**
	 * Sends the user's message, with the paths of its attachments; while 如心 is working it joins the current run.
	 * When the model takes images, attached pictures go along as images too (Pi shrinks them to fit), so she sees
	 * them without opening the files.
	 */
	say(text: string, attachments: FocusItem[] = []): void {
		const full = withAttachments(text, attachments);
		const run = (async () => {
			await this.reloaded;
			const images = this.vision ? await imagesOf(attachments) : [];
			const given = images.length ? images : undefined;
			if (this.session.isStreaming) await this.session.steer(full, given);
			else await this.session.prompt(full, { expandPromptTemplates: false, images: given });
		})();
		run.catch((error: unknown) => this.fail(errorText(error)));
	}

	/** A failure of hers, read into a card for the page instead of the raw exception. */
	private fail(message: string): void {
		const failure = readError(message);
		this.emit({ type: "error", text: failure.raw || message || "模型返回了错误", ...failure });
	}

	/**
	 * A failure of a run that Pi may still try again on its own: kept, not shown yet. Pi tells of every failed attempt
	 * as it happens and of the whole retry only when it ends (auto_retry_end), so the page hears of the attempts
	 * together, after the last one — and not at all when a later one went through.
	 */
	private heldFailure(message: string): void {
		this.held.push(message);
		if (this.held.length === 1) this.emit({ type: "retrying" });
	}

	/**
	 * The run's retries are over. Tried through: the failures kept are shown now, as far as there were any.
	 * Succeeded: they are dropped, since the reply that came after them answered the message after all.
	 */
	private flushFailures(succeeded = false): void {
		const kept = this.held;
		this.held = [];
		if (succeeded) return;
		for (const message of kept) this.fail(message);
	}

	/**
	 * Reconnects the MCP servers after mcp.json changed: Pi closes them and loads the file again, the conversation
	 * stays. Reloading has to wait while she works, so then it happens once she is done.
	 */
	reloadTools(): void {
		this.reloadWanted = true;
		if (!this.running && !this.session.isStreaming) void this.reloadNow();
	}

	private async reloadNow(): Promise<void> {
		if (this.reloading || !this.reloadWanted || this.running || this.session.isStreaming) return;
		this.reloading = true;
		this.reloadWanted = false;
		const work = this.session.reload().catch((error: unknown) => {
			console.error("[serene] reloading tools failed:", errorText(error));
		});
		this.reloaded = work;
		await work;
		this.reloading = false;
		// Changed again meanwhile.
		if (this.reloadWanted) void this.reloadNow();
	}

	/** Stops the current run. */
	async stop(): Promise<void> {
		await this.session.abort();
	}

	/**
	 * Every user and 如心 line and 修改记录 card of the conversation, including those compaction has summarized away:
	 * compaction only shortens what the model sees, the session file keeps every entry.
	 * The file is in the order the model saw things, and a message sent while 如心 was busy only joins after her
	 * current reply, so lines are sorted by when the page showed them instead.
	 */
	history(): ChatLine[] {
		return linesOf(this.session.sessionManager.getBranch(), WORK_DIR);
	}

	/** The question she asked that the user has not answered yet; it survives a restart. */
	pendingAsk(): Ask | undefined {
		return pendingAsk(this.session.sessionManager.getBranch());
	}

	/**
	 * Hands her a message from her agents. Idle, it starts a turn of hers, so she speaks first; busy, it joins her
	 * run before her next step. The page shows one line per task it reports.
	 */
	deliver(text: string, tasks: TaskNote[], extra: Record<string, unknown> = {}): void {
		for (const task of tasks) this.emit({ type: "task", task });
		const run = (async () => {
			await this.reloaded;
			await this.session.sendCustomMessage(
				{ customType: TASK_RESULT, content: text, display: true, details: { ...extra, tasks } },
				{ triggerTurn: true, deliverAs: "steer" },
			);
		})();
		run.catch((error: unknown) => this.fail(errorText(error)));
	}

	/**
	 * A background bash command finished: the text goes to her the way a task result does, starting a turn when she
	 * is idle, so she hears about it even if the conversation had already moved on.
	 */
	bashDone(text: string): void {
		this.deliver(text, []);
	}

	/**
	 * A reminder came due: same path, so she brings it up as if she thought of it herself. A missed one is marked,
	 * so the approval gate holds her next action until the user says it is still wanted.
	 */
	reminderFired(text: string, missed?: string): void {
		this.deliver(text, [], missed ? { [MISSED_REMINDER]: missed } : {});
	}

	/**
	 * The handover of this clone: what was settled, what was done, what is still open, and what is worth remembering
	 * for good. Nothing goes into the conversation itself.
	 *
	 * A clone forked off another conversation (`fork`) starts with a copy of that conversation up to the fork. That
	 * part is shown to her as background only, so what the other side already has is not handed over again; and with
	 * nothing said since the fork there is nothing to hand over, and no model is asked. A blank clone hands over
	 * from its whole context, as before.
	 */
	async handOver(name: string, contextWindow: number, fork?: { conv: string; entry: string }): Promise<Handover> {
		const model = this.session.model;
		if (!model) throw new Error("没有可用的模型");
		// Within her window, with room for the reply: a Chinese character can take about a token.
		const limit = Math.max(4000, Math.floor(contextWindow * 0.6));
		const split = fork ? splitAtFork(this.session.sessionManager.getBranch(), fork.entry) : undefined;
		let input: string;
		let prompt = HANDOVER_PROMPT;
		if (split) {
			if (!split.after.some(isSaid)) return { clone: name, ...NO_HANDOVER };
			const fresh = clipStart(serializeEntries(split.after), limit);
			const background = clipStart(serializeEntries(split.before), Math.min(FORK_BACKGROUND_LIMIT, Math.max(0, limit - fresh.length)));
			const where = fork!.conv === MAIN ? "主对话里已经有" : "原来那个对话里已经有";
			input = [
				background && `## 分叉之前（${where}，只作背景，不要交接）\n${background}`,
				`## 分身里新聊的（只交接这一段）\n${fresh}`,
			].filter(Boolean).join("\n\n");
			prompt = `${HANDOVER_PROMPT}\n\n${FORK_NOTE}`;
		} else {
			input = clipStart(serializeConversation(convertToLlm(this.session.sessionManager.buildSessionContext().messages)), limit);
		}
		const reply = await ask(this.session.modelRuntime, model, `${personaPrompt()}\n\n${prompt}`, input, undefined, 2000);
		return { clone: name, ...parseHandover(reply) };
	}

	/**
	 * A clone's handover goes into this conversation quietly: it is in her context from now on, and the page shows a
	 * card, but no turn starts. While she works it waits for the end of her current step (Pi holds it back).
	 */
	async takeHandover(handover: Handover): Promise<void> {
		await this.reloaded;
		const parts = [`（系统消息，对方看不到这段原文）你的分身「${handover.clone}」聊完合并回来了，下面是它交接给你的。安静记下就好，不用回应，也别主动提起；对方问起那边的事再说。`];
		if (handover.conclusions) parts.push(`结论：\n${handover.conclusions}`);
		if (handover.done) parts.push(`做过的事：\n${handover.done}`);
		if (handover.open) parts.push(`没做完的：\n${handover.open}`);
		await this.session.sendCustomMessage(
			{ customType: CLONE_MERGE, content: parts.join("\n\n"), display: true, details: handover },
			{ triggerTurn: false },
		);
		this.emit({ type: "merge", handover });
	}

	/** Writes the part of a handover worth keeping into today's diary. */
	async rememberHandover(handover: Handover): Promise<void> {
		const note = handover.remember.trim();
		if (!note) return;
		const clipped = [...`分身「${handover.clone}」里：${note}`].slice(0, NOTE_LIMIT).join("");
		await addNote(clipped, this.session.model, this.session.modelRuntime, undefined);
	}

	/** Stops work and detaches from the session. */
	dispose(): void {
		this.unsubscribe();
		this.session.dispose();
	}

	private forward(event: AgentSessionEvent): void {
		switch (event.type) {
			case "agent_start":
				this.running = true;
				this.firstTextAt = undefined;
				this.emit({ type: "busy", busy: true });
				this.set({ kind: "thinking" });
				return;
		case "agent_settled":
			this.running = false;
			this.tools.clear();
			this.liveEdits.clear();
			this.set({ kind: "idle" });
			this.emit({ type: "busy", busy: false });
			// A run stopped by the user ends without a word on its retries: a failure kept meanwhile is shown now.
			if (this.held.length) this.flushFailures();
			if (this.learned !== undefined) this.learnedWindow(this.learned);
				// After the settle event has returned; a message sent meanwhile starts a run, which reload waits out.
				else if (this.reloadWanted) setTimeout(() => void this.reloadNow(), 0);
				return;
			case "message_update":
				this.streamed(event.assistantMessageEvent);
				return;
			case "message_end": {
				if (event.message.role === "user") {
					this.userStored(event.message);
					return;
				}
				if (event.message.role !== "assistant") return;
			const text = joinText(event.message.content);
			// Pi persists this same object right after notifying us, so history() can put the line where the page showed it.
			(event.message as Shown).sereneShownAt = this.firstTextAt ?? Date.now();
			this.firstTextAt = undefined;
			// stopped: the user cut it short. An empty reply then is no failure, and the page does not say so.
			this.emit({ type: "reply", text, stopped: event.message.stopReason === "aborted" });
				if (text) this.replyStored(event.message);
				// With tool calls the status already names the tool that runs next; a plain reply leaves her thinking.
				if (!event.message.content.some((part) => part.type === "toolCall")) this.set({ kind: "thinking" });
			if (event.message.stopReason === "error") {
				const message = event.message.errorMessage ?? "";
				// Pi compacts and retries after an overflow on its own; the window it names fixes the next ones.
				const window = windowFromError(message);
				if (window !== undefined && window < this.contextWindow) {
					this.learned = window;
					return;
				}
				this.heldFailure(message);
			}
			return;
		}
			// Pi emits this before the approval gate runs; while a request is open the status says so instead.
			case "tool_execution_start":
				this.tools.set(event.toolCallId, { name: event.toolName, args: event.args });
				this.liveEdits.update(event.toolCallId, event.toolName, event.args);
				this.set({ kind: "tool", label: toolLabel(event.toolName) });
				return;
		case "tool_execution_end": {
			const call = this.tools.get(event.toolCallId);
			this.tools.delete(event.toolCallId);
			// Failed and rejected calls did nothing, so they get no line — except bash, where a failed command did run.
			const action = call ? actionOf(call.name, call.args, WORK_DIR) : undefined;
			if (action && call) {
				if (event.isError && call.name === "bash") action.failed = true;
				this.emit({ type: "action", action, call: event.toolCallId });
			}
			this.liveEdits.end(event.toolCallId, !event.isError);
			const still = [...this.tools.values()].at(-1);
			this.set(still === undefined ? { kind: "thinking" } : { kind: "tool", label: toolLabel(still.name) });
			return;
		}
			case "auto_retry_start":
				this.set({ kind: "retrying" });
				return;
			case "auto_retry_end":
				// Tried through: what failed and was kept goes to the page now. Succeeded: it is dropped.
				this.flushFailures(event.success);
				this.set(this.running ? { kind: "thinking" } : { kind: "idle" });
				return;
			case "compaction_end":
				this.set(this.running ? { kind: "thinking" } : { kind: "idle" });
				return;
			case "compaction_start":
				this.set({ kind: "compacting" });
				return;
			default:
				return;
		}
	}

	/**
	 * Pi writes the message to the session file in the same tick, right after telling us, so once this tick is over
	 * its entry is there; found by the message object itself, which the entry holds.
	 */
	private userStored(message: object): void {
		queueMicrotask(() => {
			const branch = this.session.sessionManager.getBranch();
			for (let i = branch.length - 1; i >= 0; i--) {
				const entry = branch[i];
				if (entry.type !== "message" || entry.message !== message || entry.message.role !== "user") continue;
				const content = entry.message.content;
				const raw = typeof content === "string" ? content : joinText(content);
				const { text } = splitAttachments(raw.replace(REPORT_NOTE, ""));
				if (text) this.emit({ type: "user_entry", id: entry.id, text });
				return;
			}
		});
	}

	/** Same as userStored, for a reply of hers. */
	private replyStored(message: object): void {
		queueMicrotask(() => {
			const branch = this.session.sessionManager.getBranch();
			for (let i = branch.length - 1; i >= 0; i--) {
				const entry = branch[i];
				if (entry.type !== "message" || entry.message !== message) continue;
				this.emit({ type: "serene_entry", id: entry.id });
				return;
			}
		});
	}

	/** Text deltas mean she is typing; streaming tool arguments (a whole file for write) mean she is already at that tool. */
	private streamed(update: AssistantMessageEvent): void {
		switch (update.type) {
			case "text_delta":
				this.firstTextAt ??= Date.now();
				this.emit({ type: "delta", text: update.delta });
				this.set({ kind: "typing" });
				return;
			case "thinking_start":
				this.set({ kind: "thinking" });
				this.emit({ type: "thinking", phase: "start" });
				return;
			case "thinking_delta":
				if (update.delta) this.emit({ type: "thinking", phase: "delta", text: update.delta });
				return;
			case "thinking_end":
				this.emit({ type: "thinking", phase: "end" });
				return;
			case "toolcall_start":
			case "toolcall_delta": {
				const part = update.partial.content[update.contentIndex];
				// The name can arrive after the first chunk; until then she is still thinking.
				if (part?.type === "toolCall" && part.name) {
					this.set({ kind: "tool", label: toolLabel(part.name) });
					if (part.id) this.liveEdits.update(part.id, part.name, part.arguments);
				}
				return;
			}
			default:
				return;
		}
	}

	private set(next: Activity): void {
		if (sameActivity(next, this.current)) return;
		this.current = next;
		this.emit({ type: "activity", text: statusText(next) });
	}
}

const HANDOVER_PROMPT = `## 现在要做的事
你在跟对方的一个分身对话里（下面是这个对话的记录，[User] 是对方，[Assistant] 是你）。对方要把这个分身合并回主对话了，主对话里的你没看过这边。写一份交接，由你自己决定哪些值得交过去：
- 只交对主对话有用的东西，闲聊、寒暄、过程细节不要。
- 每一栏几句话或几条「- 」，没有就写「无」。
- 不编没出现过的事。

严格按这个格式输出四栏：
【结论】这边定下来的事、得出的结论
【做过的事】这边帮对方实际做了什么（改了哪些文件、跑了什么、派了什么任务），写结果
【没做完的】还没做完、还在等的事
【长期记住】值得写进日记长期记住的一句话（关于对方的事实、偏好、约定）；没有就写「无」`;

const FORK_NOTE = `这个分身是从别的对话的某一条消息分叉出来的。「分叉之前」那段那边的你已经知道，只用来理解背景；只交接「分身里新聊的」那段里新出现的东西。分叉之前就有的结论、做过的事、没做完的事、记过的事，一律不要再写；新聊的部分只是接着推进了它们，就只写新的进展。`;

/** At most this much of the conversation before the fork goes in, as background; what came after comes first. */
const FORK_BACKGROUND_LIMIT = 6000;

const NO_HANDOVER: Omit<Handover, "clone"> = { conclusions: "", done: "", open: "", remember: "" };

/**
 * A forked clone's branch cut where the fork was: `entry` is the reply it was forked from, and the tool results
 * right after it came along with it. Undefined when the entry is not on the branch (then the whole context is used).
 */
export function splitAtFork(branch: SessionEntry[], entry: string): { before: SessionEntry[]; after: SessionEntry[] } | undefined {
	let end = branch.findIndex((item) => item.id === entry);
	if (end < 0) return undefined;
	while (end + 1 < branch.length) {
		const next = branch[end + 1];
		if (next.type === "message" && next.message.role === "toolResult") end++;
		else break;
	}
	return { before: branch.slice(0, end + 1), after: branch.slice(end + 1) };
}

/** Whether an entry is something said in the chat: a message of the user's or a reply of hers. */
function isSaid(entry: SessionEntry): boolean {
	return entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant");
}

/**
 * Entries as the text the model reads. Every entry is still in the file after a compaction, so its summary (and a
 * branch summary) would only say again what the entries say; those are left out.
 */
function serializeEntries(entries: SessionEntry[]): string {
	const plain = entries.filter((entry) => entry.type !== "compaction" && entry.type !== "branch_summary");
	return serializeConversation(convertToLlm(plain.flatMap(sessionEntryToContextMessages)));
}

/** The last `limit` characters, with a mark where the start was cut. */
function clipStart(text: string, limit: number): string {
	if (limit <= 0) return "";
	return text.length > limit ? `…（更早的部分省略）\n${text.slice(-limit)}` : text;
}

/** The four parts of a handover from her reply; a reply without the marks counts as conclusions. */
export function parseHandover(reply: string): Omit<Handover, "clone"> {
	const part = (name: string) => {
		const match = new RegExp(`【${name}】([\\s\\S]*?)(?=【(?:结论|做过的事|没做完的|长期记住)】|$)`).exec(reply);
		const text = match?.[1]?.trim() ?? "";
		return /^[（(]?无[）)。.]?$/.test(text) ? "" : text;
	};
	const marked = /【(?:结论|做过的事|没做完的|长期记住)】/.test(reply);
	return {
		conclusions: marked ? part("结论") : reply.trim(),
		done: marked ? part("做过的事") : "",
		open: marked ? part("没做完的") : "",
		remember: marked ? part("长期记住") : "",
	};
}

function sameActivity(a: Activity, b: Activity): boolean {
	if (a.kind === "tool" && b.kind === "tool") return a.label === b.label;
	return a.kind === b.kind;
}

function toolLabel(toolName: string): string {
	switch (toolName) {
		case "read":
		case "ls":
		case "find":
		case "grep":
			return "在翻你的文件";
		case "bash":
			return "在你电脑上跑点东西";
		case "write":
		case "edit":
			return "在写文件";
		// Memory is kept quietly; to the user it is part of thinking.
		case "remember":
		case "update_core_memory":
		case "recall":
			return "在想";
		case "ask_user":
			return "在等你回答";
		case PEEK_TOOL:
			return "在看另一个对话";
		default: {
			const server = /^mcp__(.+?)__/.exec(toolName)?.[1];
			return server ? `在操作 ${server}` : "在忙";
		}
	}
}

/** Larger pictures stay a path; she can still open them with read. */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_IMAGES = 8;

/** The attached files that are pictures Pi can send (jpg, png, gif, webp, bmp), read as image blocks. */
async function imagesOf(attachments: FocusItem[]): Promise<ImageContent[]> {
	const images: ImageContent[] = [];
	for (const item of attachments) {
		if (item.kind !== "file" || images.length >= MAX_IMAGES) continue;
		try {
			if ((await stat(item.path)).size > MAX_IMAGE_BYTES) continue;
			const mimeType = await detectSupportedImageMimeTypeFromFile(item.path);
			if (!mimeType) continue;
			images.push({ type: "image", data: (await readFile(item.path)).toString("base64"), mimeType });
		} catch {
			// Unreadable now: the path in the message is still there.
		}
	}
	return images;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
