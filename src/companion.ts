// The companion: one long-lived Pi session wired to Serene's persona, approval gate and data directory.
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	type AgentSession,
	type AgentSessionEvent,
	createAgentSession,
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
import { type Connection, DATA_DIR, PROVIDER_ID, SESSIONS_DIR } from "./config.ts";
import { contextTrimExtension, mcpTrimExtension } from "./context-trim.ts";
import { compactionFor, windowFromError } from "./context-window.ts";
import { type Delegation, delegationExtension } from "./delegation.ts";
import { focusExtension, type FocusItem, migrateFocusMessages, type ShownFocus, splitAttachments, withAttachments } from "./focus.ts";
import { MCP_LOG, loadedMcpConfig, mcpOfferExtension } from "./mcp.ts";
import { memoryExtension } from "./memory-extension.ts";
import { personaPrompt } from "./persona.ts";
import { MISSED_REMINDER, remindersExtension } from "./reminders.ts";
import { skillToolsExtension } from "./skill-tools.ts";
import { PRESET_SKILLS_DIR } from "./skills.ts";
import { type ChatLine, joinText, linesOf, type Shown } from "./transcript.ts";

export type { ChatLine } from "./transcript.ts";

/** What the page receives as it happens. */
export type ChatEvent =
	| { type: "busy"; busy: boolean }
	| { type: "delta"; text: string }
	| { type: "reply"; text: string }
	| { type: "activity"; text: string }
	| { type: "error"; text: string }
	| { type: "changes"; files: FileChange[] }
	/** A tool call of hers that went through, as one line: "如心 读取了 notes.md". */
	| { type: "action"; action: Action }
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
	| { type: "user_entry"; id: string; text: string };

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

/** The companion that runs now; background bash results go to it, whoever that is by then. */
let currentCompanion: () => Companion | undefined = () => undefined;
/** Sets who background bash results reach. */
export function bashDeliversTo(getter: () => Companion | undefined): void {
	currentCompanion = getter;
}

/** Opens the most recent conversation (or a new one) on the configured model. */
export async function openCompanion(
	connection: Connection,
	gate: ApprovalGate,
	emit: (event: ChatEvent) => void,
	/** Called once 如心 is idle after an overflow error named a smaller window than the configured one. */
	learnedWindow: (window: number) => void,
	delegation: Delegation,
): Promise<Companion> {
	const bashEvents: BashEvents = {
		updated: (run) => emit({ type: "bash", run }),
		// Routed through the server's current companion: a background command must reach whoever runs now,
		// not the session it started in.
		delivered: (text) => {
			currentCompanion()?.bashDone(text);
		},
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
			gate.extension(),
			bashExtension(bashEvents),
			remindersExtension(),
			// Trims her context: old big tool results become placeholders, long MCP results are cut at the tail.
			contextTrimExtension(),
			mcpTrimExtension(),
			// Reloads through the server's current companion, after her run is over, so a new skill shows up next turn.
			skillToolsExtension(() => currentCompanion()?.reloadTools()),
			changesExtension((files) => emit({ type: "changes", files })),
			memoryExtension(modelRuntime),
			focusExtension(),
			delegationExtension(delegation),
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

	const sessionManager = SessionManager.continueRecent(WORK_DIR, SESSIONS_DIR);
	// Before the session builds 如心's context from it, so folders picked the old way leave it at once.
	migrateFocusMessages(sessionManager);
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
	return new Companion(session, emit, connection.contextWindow, learnedWindow, connection.vision === true);
}

/** A running conversation and the translation of its events into chat events. */
export class Companion {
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
	/** When the reply being streamed first showed text on the page; that is where its line sits in the chat. */
	private firstTextAt: number | undefined;
	/** mcp.json changed and the session has not loaded it yet. */
	private reloadWanted = false;
	private reloading = false;
	/** Settles when a reload in progress is done; a message waits for it, so it never starts a run mid-reload. */
	private reloaded: Promise<void> = Promise.resolve();

	constructor(
		session: AgentSession,
		emit: (event: ChatEvent) => void,
		contextWindow: number,
		learnedWindow: (window: number) => void,
		vision: boolean,
	) {
		this.session = session;
		this.vision = vision;
		this.emit = emit;
		this.contextWindow = contextWindow;
		this.learnedWindow = learnedWindow;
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
		run.catch((error: unknown) => this.emit({ type: "error", text: errorText(error) }));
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
		run.catch((error: unknown) => this.emit({ type: "error", text: errorText(error) }));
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
				this.set({ kind: "idle" });
				this.emit({ type: "busy", busy: false });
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
				this.emit({ type: "reply", text });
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
					this.emit({ type: "error", text: message || "模型返回了错误" });
				}
				return;
			}
			// Pi emits this before the approval gate runs; while a request is open the status says so instead.
			case "tool_execution_start":
				this.tools.set(event.toolCallId, { name: event.toolName, args: event.args });
				this.set({ kind: "tool", label: toolLabel(event.toolName) });
				return;
		case "tool_execution_end": {
			const call = this.tools.get(event.toolCallId);
			this.tools.delete(event.toolCallId);
			// Failed and rejected calls did nothing, so they get no line — except bash, where a failed command did run.
			const action = call ? actionOf(call.name, call.args, WORK_DIR) : undefined;
			if (action && call) {
				if (event.isError && call.name === "bash") action.failed = true;
				this.emit({ type: "action", action });
			}
			const still = [...this.tools.values()].at(-1);
			this.set(still === undefined ? { kind: "thinking" } : { kind: "tool", label: toolLabel(still.name) });
			return;
		}
			case "auto_retry_start":
				this.set({ kind: "retrying" });
				return;
			case "auto_retry_end":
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
				if (part?.type === "toolCall" && part.name) this.set({ kind: "tool", label: toolLabel(part.name) });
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
