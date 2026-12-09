// 如心's agents at work: each task is its own Pi session in DATA_DIR/agents/sessions, with its own prompt, tools,
// skills and MCP servers, and no part of the main chat. 如心 hands a task over with `delegate` and goes on; when the
// task's run settles, only the agent's last reply goes back to her, as a message that starts a turn of hers if she is
// idle. Tasks are listed in DATA_DIR/agents/tasks.json.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	type AgentSession,
	createAgentSession,
	createMcpExtension,
	defineTool,
	DefaultResourceLoader,
	type ExtensionFactory,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	type AgentDef,
	bindable,
	checkBinding,
	DELETE_AGENT_TOOL,
	findAgent,
	mcpByServer,
	mcpToolNames,
	OPTIONAL_TOOLS,
	removeAgent,
	saveAgent,
	listAgents,
	READ_TOOLS,
	REPORT_NOTE,
	TASK_RESULT,
	type TaskNote,
	type TaskStatus,
	writes,
} from "./agents.ts";
import type { ApprovalGate } from "./approval.ts";
import { bashExtension } from "./bash.ts";
import { changesExtension } from "./changes.ts";
import { type ChatEvent, Companion } from "./companion.ts";
import { type Connection, DATA_DIR, PROVIDER_ID } from "./config.ts";
import { contextTrimExtension, mcpTrimExtension } from "./context-trim.ts";
import { compactionFor } from "./context-window.ts";
import { agentMcpConfig, MCP_LOG } from "./mcp.ts";
import { PRESET_SKILLS_DIR } from "./skills.ts";
import { type ChatLine, joinText, linesOf } from "./transcript.ts";

const AGENTS_DIR = join(DATA_DIR, "agents");
export const TASK_SESSIONS_DIR = join(AGENTS_DIR, "sessions");
export const TASKS_FILE = join(AGENTS_DIR, "tasks.json");
const WORK_DIR = homedir();

/** Tasks running at once; more wait in line. Agents that write run one at a time, so their edits never cross. */
const MAX_RUNNING = 3;
/** A run longer than this is stopped and reported as failed. */
const RUN_LIMIT_MS = 30 * 60 * 1000;
/** Tool calls one run of a task may make; past it the agent is told to wrap up, then stopped. */
const TOOL_LIMIT = 80;
/** Calls past the limit the agent gets to finish its sentence; then the run is stopped for real. */
const TOOL_GRACE = 20;
/** How much of a result or of a task 如心 gets back in one message. */
const RESULT_LIMIT = 12_000;
const TITLE_LIMIT = 40;

/** One task as tasks.json keeps it. */
export interface TaskRecord {
	id: string;
	number: number;
	agentId: string;
	agentName: string;
	title: string;
	/** What 如心 asked for, without the report note. */
	task: string;
	status: TaskStatus;
	createdAt: number;
	/** When it last started or got a follow-up. */
	updatedAt: number;
	endedAt?: number;
	/** The agent's last reply, or why it failed. */
	result?: string;
	reason?: string;
	sessionFile?: string;
	/** Whether 如心 has been told how it ended; false after a restart means she still has to be told. */
	delivered: boolean;
	/** Tasks she sent out together as one job share this name; only the last one back is summed up in full. */
	group?: string;
	/** The clone of hers that sent it; absent for the main conversation. Its result goes back there while it is open. */
	conv?: string;
}

/** A task as the session list shows it. */
export interface TaskView {
	id: string;
	number: number;
	agent: string;
	title: string;
	status: TaskStatus;
	createdAt: number;
	updatedAt: number;
	endedAt?: number;
}

/** Events of one task's chat, for the page while it shows that chat; the task list when a task changes. */
export type DelegationEvent = { type: "task_event"; task: string; event: ChatEvent } | { type: "tasks"; tasks: TaskView[] };

interface TasksFile {
	next: number;
	tasks: TaskRecord[];
}

/** A task whose session is open: while it runs, and while a follow-up is on its way. */
interface Live {
	record: TaskRecord;
	session: AgentSession;
	view: Companion;
	timer?: NodeJS.Timeout;
	timedOut: boolean;
	/** Tool calls this run has made; past TOOL_LIMIT the agent is told to wrap up, then stopped. */
	tools: number;
	/** Set once the wrap-up warning went in; the stop that follows says why. */
	warned: boolean;
	/** Set when the run is stopped for good over the tool budget. */
	overBudget: boolean;
	unsubscribe: () => void;
}

export interface DelegationDeps {
	gate: ApprovalGate;
	emit: (event: DelegationEvent) => void;
	/**
	 * Hands a message to the conversation of hers that sent the task (`conv`, absent for the main one), or to the
	 * main one when that is gone; false when there is none right now, so it is tried again later.
	 */
	deliver: (text: string, tasks: TaskNote[], conv?: string) => boolean;
}

export class Delegation {
	private readonly deps: DelegationDeps;
	private file: TasksFile;
	private readonly live = new Map<string, Live>();
	private connection: Connection | undefined;
	private runtime: ModelRuntime | undefined;
	/** Set once a main session can take messages; until then results wait. */
	private interruptedTold = false;

	constructor(deps: DelegationDeps) {
		this.deps = deps;
		this.file = readTasks();
		// The app quit (or crashed) while these ran: their sessions are gone, so they are interrupted.
		let changed = false;
		for (const record of this.file.tasks) {
			if (record.status === "running" || record.status === "queued") {
				record.status = "interrupted";
				record.endedAt = Date.now();
				record.delivered = false;
				changed = true;
			}
		}
		if (changed) this.save();
	}

	/** The connection agents run on; tasks already running keep theirs. */
	async connect(connection: Connection): Promise<void> {
		this.connection = connection;
		this.runtime = await ModelRuntime.create({ authPath: join(DATA_DIR, "auth.json"), modelsPath: join(DATA_DIR, "models.json") });
	}

	/** Called once 如心's main session is open: tells her what ended while she could not hear it. */
	mainReady(): void {
		const pending = this.file.tasks.filter((record) => !record.delivered && record.status !== "running" && record.status !== "queued");
		if (pending.length === 0) return;
		const interrupted = pending.filter((record) => record.status === "interrupted");
		const ended = pending.filter((record) => record.status !== "interrupted");
		for (const record of ended) this.report(record);
		if (interrupted.length && !this.interruptedTold) {
			const text = interruptedText(interrupted);
			if (this.deps.deliver(text, interrupted.map(note))) {
				this.interruptedTold = true;
				for (const record of interrupted) record.delivered = true;
				this.save();
			}
		}
	}

	/** Tasks of one agent that are queued or running; an agent with any of them is not deleted. */
	openTasksOf(agentId: string): TaskView[] {
		return this.file.tasks.filter((record) => record.agentId === agentId && (record.status === "queued" || record.status === "running")).map(viewOf);
	}

	/** Whether a task of this id is here, and whether it is queued, running or has a follow-up on its way. */
	taskState(id: string): "none" | "open" | "closed" {
		const record = this.file.tasks.find((item) => item.id === id);
		if (!record) return "none";
		const open = this.live.has(id) || this.followUps.has(id) || record.status === "queued" || record.status === "running";
		return open ? "open" : "closed";
	}

	/**
	 * Tasks from an imported backup, already checked by backup.ts: one with the id of a task here replaces it, the
	 * rest are added. A number already taken here gets the next free one, so #n stays unique.
	 */
	importTasks(records: TaskRecord[]): void {
		for (const record of records) {
			const at = this.file.tasks.findIndex((item) => item.id === record.id);
			if (at >= 0) {
				this.file.tasks[at] = { ...record, number: this.file.tasks[at].number };
				continue;
			}
			const taken = this.file.tasks.some((item) => item.number === record.number);
			const number = taken ? this.file.next : record.number;
			this.file.tasks.push({ ...record, number });
			this.file.next = Math.max(this.file.next, number + 1);
		}
		this.save();
		this.changed();
	}

	list(): TaskView[] {
		return [...this.file.tasks].sort((a, b) => b.updatedAt - a.updatedAt).map(viewOf);
	}

	/** The lines of a task's chat: the live session while it is open, else its file. */
	history(id: string): ChatLine[] {
		const live = this.live.get(id);
		if (live) return live.view.history();
		const record = this.record(id);
		if (!record.sessionFile || !existsSync(record.sessionFile)) return [];
		try {
			return linesOf(SessionManager.open(record.sessionFile, TASK_SESSIONS_DIR).getBranch(), WORK_DIR);
		} catch (error) {
			console.error("[serene] reading task session:", errorText(error));
			return [];
		}
	}

	/** What the page shows above a task's chat. */
	state(id: string): { task: TaskView; busy: boolean; status: string } {
		const record = this.record(id);
		const live = this.live.get(id);
		return { task: viewOf(record), busy: live?.view.busy ?? false, status: live ? live.view.status : statusWord(record.status) };
	}

	/** Starts a task, or puts it in line; returns what 如心's tool call answers. */
	delegate(agentRef: string, title: string, task: string, group?: string, conv?: string): string {
		const agent = findAgent(agentRef);
		if (!agent) return `没有叫「${agentRef}」的代理。能用的有：${listAgents().map((item) => item.name).join("、")}。`;
		const body = task.trim();
		if (!body) return "任务内容是空的，没派出去。";
		const record: TaskRecord = {
			id: randomBytes(6).toString("hex"),
			number: this.file.next++,
			agentId: agent.id,
			agentName: agent.name,
			title: clipTitle(title.trim() || body),
			task: body,
			status: "queued",
			createdAt: Date.now(),
			updatedAt: Date.now(),
			delivered: false,
			group: group?.trim() ? group.trim().slice(0, 40) : undefined,
			conv,
		};
		this.file.tasks.push(record);
		this.save();
		this.pump();
		// pump() has either started it (it is in `starting` until its chat opens) or left it in line.
		const where = this.starting.has(record.id) || this.live.has(record.id) ? "已经开始做了" : "现在排在队里，前面的做完就开始";
		return `派给 ${agent.name} 了，任务 #${record.number}，${where}。结果做完会自动送到你这里，不用等，也不用去查。手上没别的事就先结束这一轮，跟对方说一声你让人去办了。`;
	}

	/** A follow-up for a task: joins its run, or starts it again in the same chat. */
	async message(ref: number | string, text: string): Promise<string> {
		const record = this.byRef(ref);
		if (!record) return `找不到任务 #${ref}。`;
		const body = text.trim();
		if (!body) return "话是空的，没发。";
		const live = this.live.get(record.id);
		if (live) {
			await live.session.steer(body + REPORT_NOTE);
			return `补给任务 #${record.number} 了，它会接着做，结果照样自动送到。`;
		}
		if (record.status === "queued") return `任务 #${record.number} 还在排队，没开始，等它开始后再补充吧。`;
		const agent = findAgent(record.agentId);
		if (!agent) return `任务 #${record.number} 的代理「${record.agentName}」已经被删了，没法接着聊，重新派一个吧。`;
		if (!record.sessionFile || !existsSync(record.sessionFile)) return `任务 #${record.number} 的对话记录不在了，重新派一个吧。`;
		record.status = "queued";
		record.updatedAt = Date.now();
		record.delivered = false;
		record.result = undefined;
		record.reason = undefined;
		record.endedAt = undefined;
		this.followUps.set(record.id, body);
		this.save();
		this.pump();
		return `任务 #${record.number} 接着做了，结果照样自动送到。`;
	}

	/** Stops a task; 如心 is told it was stopped. */
	async stop(ref: number | string, by: "user" | "serene"): Promise<string> {
		const record = this.byRef(ref);
		if (!record) return `找不到任务 #${ref}。`;
		const live = this.live.get(record.id);
		if (live) {
			this.stoppedBy.set(record.id, by);
			await live.session.abort();
			return `任务 #${record.number} 停下了。`;
		}
		if (record.status === "queued") {
			this.followUps.delete(record.id);
			this.end(record, "stopped", undefined, by === "user" ? "被用户停下了" : "被你停下了");
			return `任务 #${record.number} 还没开始，已经取消了。`;
		}
		return `任务 #${record.number} 已经结束了。`;
	}

	/** Deletes a task and its chat; a running one is stopped first, and 如心 hears nothing more of it. */
	async remove(id: string): Promise<void> {
		const record = this.record(id);
		const live = this.live.get(id);
		if (live) {
			// Out of the map first, so the settle event of the abort finds it gone and reports nothing.
			this.live.delete(id);
			clearTimeout(live.timer);
			live.unsubscribe();
			await live.session.abort().catch(() => {});
			live.view.dispose();
		}
		this.followUps.delete(id);
		this.file.tasks = this.file.tasks.filter((item) => item.id !== id);
		this.save();
		if (record.sessionFile) rmSync(record.sessionFile, { force: true });
		this.changed();
	}

	/** Stops every running task; used when the app quits. Their records say interrupted on the next start. */
	dispose(): void {
		for (const live of this.live.values()) live.view.dispose();
		this.live.clear();
	}

	// ---- Running ----

	private readonly followUps = new Map<string, string>();
	private readonly stoppedBy = new Map<string, "user" | "serene">();

	/** Starts queued tasks while there is room, oldest first. */
	private pump(): void {
		for (const record of this.file.tasks) {
			if (record.status !== "queued" || this.starting.has(record.id)) continue;
			if (this.live.size + this.starting.size >= MAX_RUNNING) break;
			const agent = findAgent(record.agentId);
			if (!agent) {
				this.end(record, "failed", undefined, `代理「${record.agentName}」已经被删了`);
				continue;
			}
			if (writes(agent) && this.writerBusy()) continue;
			this.starting.add(record.id);
			void this.run(record, agent).finally(() => this.starting.delete(record.id));
		}
		this.changed();
	}

	private readonly starting = new Set<string>();

	private writerBusy(): boolean {
		const ids = [...this.live.keys(), ...this.starting];
		return ids.some((id) => {
			const record = this.file.tasks.find((item) => item.id === id);
			const agent = record && findAgent(record.agentId);
			return agent !== undefined && writes(agent);
		});
	}

	private async run(record: TaskRecord, agent: AgentDef): Promise<void> {
		if (!this.connection || !this.runtime) return this.end(record, "failed", undefined, "还没连上模型");
		const followUp = this.followUps.get(record.id);
		this.followUps.delete(record.id);
		let live: Live;
		try {
			live = await this.open(record, agent, this.connection, this.runtime);
		} catch (error) {
			return this.end(record, "failed", undefined, `没能开始：${errorText(error)}`);
		}
		// Stopped or deleted while its session was opening.
		if (record.status !== "queued" || !this.file.tasks.includes(record)) {
			this.close(live);
			return;
		}
		record.status = "running";
		record.updatedAt = Date.now();
		this.save();
		this.changed();
		live.timer = setTimeout(() => {
			live.timedOut = true;
			void live.session.abort();
		}, RUN_LIMIT_MS);
		const text = (followUp ?? record.task) + REPORT_NOTE;
		live.session.prompt(text, { expandPromptTemplates: false }).catch((error: unknown) => {
			// Failed before a run started (no agent_settled will come), or the run threw.
			if (this.live.get(record.id) === live && !live.session.isStreaming) this.settled(live, false, errorText(error));
		});
	}

	private async open(record: TaskRecord, agent: AgentDef, connection: Connection, runtime: ModelRuntime): Promise<Live> {
		const model = runtime.getModel(PROVIDER_ID, connection.model);
		if (!model) throw new Error(`找不到模型 ${connection.model}`);
		mkdirSync(TASK_SESSIONS_DIR, { recursive: true });
		const settingsManager = SettingsManager.create(WORK_DIR, DATA_DIR);
		const fitted = compactionFor(connection.contextWindow);
		const baseCompaction = settingsManager.getCompactionSettings.bind(settingsManager);
		settingsManager.getCompactionSettings = (m) => ({ ...baseCompaction(m), ...fitted });
		const emit = (event: ChatEvent) => this.deps.emit({ type: "task_event", task: record.id, event });
		const bound = new Set(agent.skills);
		// The agent's bash behaves like 如心's: a card in its chat, background past the wait limit, a hard timeout.
		// Results that arrive after the agent settled go nowhere; the 30-minute run limit keeps that window small.
		const extensionFactories: ExtensionFactory[] = [
			this.deps.gate.extension(agent.name, { task: record.id, agent: agent.name }, "main", runtime),
			bashExtension({
				updated: (run) => emit({ type: "bash", run }),
				delivered: () => {},
			}),
			changesExtension((files) => emit({ type: "changes", files })),
			// Same context hygiene as 如心's own session: old big results become placeholders before the report goes back.
			contextTrimExtension(),
		];
		if (Object.keys(agent.mcp).length) {
			extensionFactories.push(
				createMcpExtension({ loadConfig: () => agentMcpConfig(agent.mcp), logPath: MCP_LOG }),
				mcpTrimExtension(),
			);
		}
		const resourceLoader = new DefaultResourceLoader({
			cwd: WORK_DIR,
			agentDir: DATA_DIR,
			settingsManager,
			extensionFactories,
			// Preset skills are not in agentDir; the filter below still keeps only the bound ones.
			additionalSkillPaths: [PRESET_SKILLS_DIR],
			noSkills: bound.size === 0,
			skillsOverride: (base) => ({ skills: base.skills.filter((skill) => bound.has(skill.name)), diagnostics: base.diagnostics }),
			noContextFiles: true,
			noPromptTemplates: true,
			systemPromptOverride: () => agentPrompt(agent),
			appendSystemPromptOverride: () => [],
		});
		await resourceLoader.reload();
		const sessionManager =
			record.sessionFile && existsSync(record.sessionFile)
				? SessionManager.open(record.sessionFile, TASK_SESSIONS_DIR)
				: SessionManager.create(WORK_DIR, TASK_SESSIONS_DIR);
		const { session } = await createAgentSession({
			cwd: WORK_DIR,
			agentDir: DATA_DIR,
			modelRuntime: runtime,
			model,
			settingsManager,
			resourceLoader,
			sessionManager,
			tools: [...READ_TOOLS, ...agent.tools, ...(Object.keys(agent.mcp).length ? ["mcp__*"] : [])],
		});
		await session.bindExtensions({
			mode: "rpc",
			onError: (error) => console.error(`[serene] agent extension ${error.extensionPath}: ${error.error}`),
		});
		record.sessionFile = session.sessionManager.getSessionFile();
		const view = new Companion(`task:${record.id}`, session, emit, connection.contextWindow, () => {}, connection.vision === true);
		const live: Live = { record, session, view, timedOut: false, tools: 0, warned: false, overBudget: false, unsubscribe: () => {} };
		live.unsubscribe = session.subscribe((event) => {
			if (event.type === "agent_settled") setTimeout(() => this.settled(live, event.aborted), 0);
			// The tool budget: at the limit the agent is told to wrap up, a little past it the run is stopped.
			if (event.type === "tool_execution_end" && !live.record.endedAt) {
				live.tools += 1;
				if (live.tools === TOOL_LIMIT) {
					live.warned = true;
					void live.session
						.steer(
							`（系统提示：你已经用了 ${TOOL_LIMIT} 次工具调用，达到这个任务的上限。别再开新的探查了。现在就用已有的信息收尾：在最后一条回复里写清完成了什么、做到哪一步、还剩什么没做。你的最后一条回复会交给如心。）`,
						)
						.catch(() => {});
				} else if (live.tools >= TOOL_LIMIT + TOOL_GRACE) {
					live.overBudget = true;
					void live.session.abort().catch(() => {});
				}
			}
		});
		this.live.set(record.id, live);
		return live;
	}

	/** A run of a task is over: the record says how, and 如心 gets the agent's last reply. */
	private settled(live: Live, aborted: boolean, thrown?: string): void {
		const { record } = live;
		if (this.live.get(record.id) !== live) return;
		const last = [...live.session.messages].reverse().find((message) => message.role === "assistant");
		const reply = last && last.role === "assistant" ? joinText(last.content) : "";
		this.close(live);
		const by = this.stoppedBy.get(record.id);
		this.stoppedBy.delete(record.id);
		if (live.timedOut) this.end(record, "failed", reply, `做了 ${RUN_LIMIT_MS / 60000} 分钟还没做完，超时停下了`);
		else if (live.overBudget) this.end(record, "failed", reply, `工具调用超过了 ${TOOL_LIMIT} 次的上限，被停下了`);
		else if (aborted) this.end(record, "stopped", reply, by === "serene" ? "被你停下了" : "被用户停下了");
		else if (thrown) this.end(record, "failed", reply, thrown);
		else if (last?.role === "assistant" && last.stopReason === "error") this.end(record, "failed", reply, last.errorMessage || "模型返回了错误");
		else if (last?.role === "assistant" && last.stopReason === "length") this.end(record, "done", reply, "最后一条回复太长被截断了");
		else this.end(record, "done", reply);
		this.pump();
	}

	private close(live: Live): void {
		clearTimeout(live.timer);
		live.unsubscribe();
		live.view.dispose();
		if (this.live.get(live.record.id) === live) this.live.delete(live.record.id);
	}

	private end(record: TaskRecord, status: TaskStatus, result: string | undefined, reason?: string): void {
		record.status = status;
		record.result = result;
		record.reason = reason;
		record.endedAt = Date.now();
		record.updatedAt = record.endedAt;
		record.delivered = false;
		this.save();
		this.changed();
		this.report(record);
	}

	/** Hands how a task ended to 如心; if her session is not there, mainReady() tries again. */
	private report(record: TaskRecord): void {
		if (this.deps.deliver(resultText(record, this.pendingOfGroup(record)), [note(record)], record.conv)) {
			record.delivered = true;
			this.save();
		}
	}

	/** The tasks of the same group that have not come back yet; a group's last one back gets the full sum-up. */
	private pendingOfGroup(record: TaskRecord): TaskRecord[] {
		if (!record.group) return [];
		return this.file.tasks.filter(
			(item) => item !== record && item.group === record.group && !["done", "failed", "stopped", "interrupted"].includes(item.status),
		);
	}

	private changed(): void {
		this.deps.emit({ type: "tasks", tasks: this.list() });
	}

	private record(id: string): TaskRecord {
		const record = this.file.tasks.find((item) => item.id === id);
		if (!record) throw new Error("这个任务已经不在了");
		return record;
	}

	/** A task by its number (如心 says #3) or id (the page). */
	private byRef(ref: number | string): TaskRecord | undefined {
		const number = typeof ref === "number" ? ref : /^#?\d+$/.test(ref.trim()) ? Number(ref.trim().replace("#", "")) : Number.NaN;
		return this.file.tasks.find((item) => item.id === ref || item.number === number);
	}

	private save(): void {
		mkdirSync(AGENTS_DIR, { recursive: true });
		const temp = `${TASKS_FILE}.tmp`;
		writeFileSync(temp, `${JSON.stringify(this.file, null, 2)}\n`, { mode: 0o600 });
		renameSync(temp, TASKS_FILE);
	}
}

// ---- 如心's side: the tools, and what she reads about her agents ----

/**
 * The extension in each conversation of hers: her agents in the system prompt, and the tools to use them. `conv` is
 * the clone it runs in, absent for the main conversation; tasks sent from there report back there.
 */
export function delegationExtension(delegation: Delegation, conv?: string): ExtensionFactory {
	return (pi) => {
		pi.on("before_agent_start", (event) => ({ systemPrompt: `${event.systemPrompt}\n\n${agentsBlock()}` }));

		pi.registerTool(
			defineTool({
				name: "delegate",
				label: "派任务",
				description:
					"把一件事交给一个代理去做。代理在自己的对话里做，做完后只把结果交回给你，过程不会占你的对话。调用后马上返回，不用等；结果会自动送到你这里。",
				parameters: Type.Object({
					agent: Type.String({ description: "代理名称，见「你的代理」" }),
					title: Type.String({ description: "任务标题，十几个字以内，对方在会话列表里看到的就是它" }),
					task: Type.String({
						description:
							"完整的任务说明。代理看不到你和对方的聊天，要把背景、目标、范围、相关路径和你想要的结果形式都写进去。派给 Editing Agent 时必须写清具体实施方案。",
					}),
					group: Type.Optional(
						Type.String({
							description:
								"批次名。同一件事要派多个代理时，几次调用都写同一个名字（比如「周报」）；一件件结果回来时你会被告知只说一句，全部回来才让你总结。单件事不用给。",
						}),
					),
				}),
				async execute(_id, params) {
					return text(delegation.delegate(params.agent, params.title, params.task, params.group, conv));
				},
			}),
		);

		pi.registerTool(
			defineTool({
				name: "message_agent",
				label: "补充任务",
				description: "给已经派出去的任务补充说明或追问，代理会在原来的对话里接着做，不用重新派。结果照样自动送到。",
				parameters: Type.Object({
					task: Type.Number({ description: "任务编号，比如 3" }),
					message: Type.String({ description: "要补充或追问的话" }),
				}),
				async execute(_id, params) {
					return text(await delegation.message(params.task, params.message + ""));
				},
			}),
		);

		pi.registerTool(
			defineTool({
				name: "create_agent",
				label: "组装代理",
				description:
					"自己组装一个新代理，之后用 delegate 派活给它。只在「你的代理」里没有合适的、而且符合「自己组装代理」那几条情况时用。按最小权限给它配：职责范围内要用的给足，肯定用不到的不给。读文件、搜索、看目录它总是有的，不用配。代理只是一个助手，描述里只写简介；它要按的详细流程写成技能（create_skill），再通过 skills 配给它。",
				parameters: Type.Object({
					name: Type.String({ description: "名字，英文或中文都行，比如 Changelog Agent，不能和已有的重名" }),
					parallel: Type.Optional(Type.Boolean({
						description:
							"它能不能和别的会写文件、跑命令的代理同时干活，默认 false（要排队，一次一个）。只在你确定它的活和别人不碰同一批文件、不共用同一个构建目录时才给 true，比如它只在固定的独立目录里干活",
					})),
					description: Type.String({
						description: "简短介绍：它负责什么、什么时候该找它、派活时要交代什么，几句话就够，600 字以内。不要写成分步流程，流程放进技能里配给它",
					}),
					tools: Type.Array(Type.Union(OPTIONAL_TOOLS.map((tool) => Type.Literal(tool))), {
						description: "读以外还要的内置工具：write 新建或覆盖文件，edit 改文件里的片段，bash 跑命令。只读的活就给空数组",
					}),
					skills: Type.Array(Type.String(), { description: "要给它的技能名，只能是你自己能用的技能。用不到就给空数组" }),
					mcp_tools: Type.Array(Type.String(), {
						description: "要给它的 MCP 工具，写你自己看到的完整工具名，比如 mcp__lark__list_messages。用不到就给空数组",
					}),
				}),
				async execute(_id, params) {
					return text(assemble(params));
				},
			}),
		);

		pi.registerTool(
			defineTool({
				name: DELETE_AGENT_TOOL,
				label: "删代理",
				description:
					"删掉一个你自己组装的代理，收不回。只在对方说不要它了、或者它已经被别的代理取代时用；删之前先跟对方说一句要删哪个。预置的和对方建的删不了。它还有在做或在排队的任务时也删不了，先用 stop_agent 停下。它配着的技能不会跟着删。",
				parameters: Type.Object({ agent: Type.String({ description: "代理名称" }) }),
				async execute(_id, params) {
					const agent = findAgent(params.agent);
					if (!agent) return text(`没有叫 ${params.agent} 的代理。`);
					if (agent.by !== "serene") return text(`${agent.name} 不是你组装的，删不了；对方要删可以去 设置 > 代理 里删。`);
					const open = delegation.openTasksOf(agent.id);
					if (open.length) {
						return text(`${agent.name} 还有任务没做完：${open.map((task) => `#${task.number}「${task.title}」`).join("、")}。先用 stop_agent 停下，再删。`);
					}
					try {
						removeAgent(agent.id);
					} catch (error) {
						return text(`没删成：${errorText(error)}`);
					}
					return text(`删掉了 ${agent.name}。它以前的任务记录还在会话列表里。`);
				},
			}),
		);

		pi.registerTool(
			defineTool({
				name: "stop_agent",
				label: "停下任务",
				description: "停下一个还在做的任务。只在对方要你停，或者这件事已经不需要了的时候用。",
				parameters: Type.Object({ task: Type.Number({ description: "任务编号" }) }),
				async execute(_id, params) {
					return text(await delegation.stop(params.task, "serene"));
				},
			}),
		);
	};
}

/** 如心 putting an agent together: the MCP tools come as the names she sees (mcp__server__tool). */
function assemble(params: { name: string; description: string; tools: string[]; skills: string[]; mcp_tools: string[]; parallel?: boolean }): string {
	const can = bindable();
	const { mcp, unknown } = mcpByServer(params.mcp_tools, can);
	const binding = checkBinding(params.skills, mcp, can);
	const refused = [...binding.refused, ...unknown];
	let agent: AgentDef | undefined;
	try {
		const agents = saveAgent({ name: params.name, description: params.description, tools: params.tools, skills: binding.skills, mcp: binding.mcp, by: "serene", parallel: params.parallel === true });
		agent = agents.find((item) => item.name.toLowerCase() === params.name.trim().replace(/\s+/g, " ").toLowerCase());
	} catch (error) {
		return `没组装成：${errorText(error)}`;
	}
	if (!agent) return "没组装成，再试一次吧。";
	const gave = [
		"读文件、搜索、看目录",
		...agent.tools,
		...agent.skills.map((name) => `技能 ${name}`),
		...mcpToolNames(agent),
	];
	const skipped = refused.length ? `\n这些不是你能给的，没配上：${refused.join("、")}。` : "";
	return `组装好了：${agent.name}，能用 ${gave.join("、")}。${skipped}\n它已经出现在「你的代理」里，对方也能在 设置 > 代理 里看到和修改它。现在用 delegate 把活派给它。`;
}

function agentsBlock(): string {
	const lines = listAgents().map((agent) => `- ${agent.name}${agent.by === "serene" ? "（你自己组装的）" : ""}：${agent.description}`);
	const can = bindable();
	const skills = can.skills.length ? can.skills.map((skill) => skill.name).join("、") : "没有";
	const mcp = can.servers.length ? can.servers.map((server) => `${server.name}（${server.tools.length} 个工具）`).join("、") : "没有";
	return `## 你的代理
你可以把事情交给下面这些代理，用 delegate 派任务。它们各自在自己的对话里做事，做完只把结果交回给你，不占你和对方的聊天。
${lines.join("\n")}

- 要翻很多文件、改很多地方、或者要花不少步骤的活，交给合适的代理；一两步就能做完的小事自己做。
- 代理看不到你们的聊天。任务里要写清背景、目标、范围、相关路径，以及你想要什么样的结果。
- 派给 Editing Agent 之前，你要先想好具体方案（改哪些文件、每处改成什么、怎么验证），写进任务里。它只按方案做，不替你规划。
- 互不相关的几件事可以在同一条回复里一起派出去。同一件事拆给几个代理一起做时，几次 delegate 都带上同一个 group（批次名）：中途一件回来了只跟对方说一句"有一件办完了"，别展开；等最后一件回来，再把整件事一起总结。
- 派完跟对方说一句你让人去办了，然后就结束这一轮，不要干等，也不要反复查。结果到了会自动送到你这里，那时你再接着说。
- 一次任务里代理最多能做 ${TOOL_LIMIT} 次工具调用。派活时把范围写窄点，别一单子塞进去几十个文件几十处改动——超了会被停下来，交回的只会是做到一半的断点。真需要做很多，就拆成几单，或者用批次（group）一起派。
- 对方问起派出去的事（"那件事怎么样了""查完没"），只要结果还没送到你这里，就说一句"那个还在做呢，好了我马上告诉你"这类的话。别去问代理进度，别用 message_agent 催，也别猜它做到哪了。
- 结果送到时对方看不到原文，你要用自己的话把要点告诉他。Editing Agent 改完的东西，必要时自己核对一下。
- 对方面前不提"代理""任务编号"这些词也行，说"我让人去查了""那边查完了"就好。

## 自己组装代理
遇到下面两种情况，而上面又没有合适的代理时，用 create_agent 自己组装一个，再用 delegate 派活给它：
- 对方明确让你找人帮忙，比如"你去找个人帮你""这个可以派给别人""别自己干了，交给别人"。
- 同一类活对方已经让你做过至少两次（这次聊天里，或者你的记忆、日记里记着），这次又来了。"同一类"看的是做法一样，不是内容一样：比如每周都让你整理会议纪要、每次都让你查某个项目的报错日志。
组装前先看上面的代理里有没有能干这活的，有就直接派，别重复组装。
组装时先跟对方说一句，比如"这活我找个人帮我盯着"，然后在同一条回复里组装、派活。组装和派活都不用等对方同意。
配什么，按最小权限：
- 读文件、搜索、看目录它总是有，不用配。
- 内置工具：要新建或覆盖文件给 write，要改文件里的片段给 edit，要跑命令（git、构建、测试、脚本）才给 bash。只是查和读的活，一个都不给。注意给了其中任何一个，默认它就和别的会写文件的代理排队，一次只跑一个；只有确认它的活和别人不会碰同一批文件、不会共用同一个构建或安装目录，才在组装时给 parallel=true 让它并行。拿不准就默认排队。
- 已经组装好的代理要开并行或关掉，用 equip_agent 的 parallel；你组装的代理排队把活堵住了，或者对方说"让它跟别的一起跑"，就是这么改。
- 已经组装好的代理缺工具，或者这类活现在要做组装时没有的事（比如原来只查，现在要跑测试），用 equip_agent 的 tools 改，传它该有的完整列表。加之前先跟对方说一声，还是按最小权限：只加这次要用的那一个，比如只是要跑测试就只加 bash。它现在没有的，才需要对方点头；拿不准就先问对方。
- 技能和 MCP：只给这类活确实要用的那几个。一个服务里只用得到两三个工具，就只给那两三个，不要整个服务都给。
- 拿不准用不用得到的，先不给；派活后它说缺什么，跟对方说一声，再用 equip_agent 的 tools 补上（对方也可以去设置里加），或者组装时在描述里写明"缺工具时说清楚缺哪个"。
- 你能给的只有你自己能用的：技能有 ${skills}；MCP 服务有 ${mcp}，具体工具名就是你自己看到的 mcp__服务名__工具名。
描述是一段简介，写给你自己以后看的：它负责什么、什么时候找它、派活时要交代什么，几句话就够，可以带一两条简单要求（比如只看某个目录）。名字简短好认，比如 Meeting Notes Agent。

## 技能和代理别混
- 技能是一套做事的详细步骤（先做什么、再做什么、文件在哪、格式什么样），用 create_skill 写。代理是一个帮你干活的助手，只带简介和它能用的工具。
- 要代理按某套流程干活：先把流程写成技能（已经有就直接用），再在 create_agent 的 skills 里带上它；代理已经组装好了就用 equip_agent 配上。别把整套流程塞进代理的描述。
- 对方只是教你一套做法、没让你找人帮忙，那就只写技能，不用组装代理。
- 流程变了改技能就行，配着它的代理下次干活自动按新的来，不用改代理。
- 你组装的代理不要了（对方说不用了，或者已经有别的代理取代它），用 delete_agent 删掉，删前说一句。预置的和对方建的你删不了。
- 你组装的代理职责变了，用 equip_agent 的 description 改简介；要给它加减 MCP 工具，用 equip_agent 的 mcp_tools，传它该有的完整列表。
组装好的代理对方能在设置里改，也能删；对方删了就是不想要，别再组装一样的。`;
}

function agentPrompt(agent: AgentDef): string {
	const own =
		agent.instructions ??
		`你是 ${agent.name}，替如心完成她交给你的任务。\n你的职责：${agent.description}\n只做任务要求的事，不扩大范围。`;
	return `${own}

## 你在哪
- 你在用户的 Mac 上，主目录是 ${WORK_DIR}，也是你的工作目录。你以用户的权限运行。
- 你的任务来自如心，她是用户的朋友和助手。你不和用户直接对话；改文件、跑命令前界面会请用户确认，被拒绝了就换办法或者在结果里说明。
- 不碰密码、密钥、私钥、浏览器 Cookie 这类东西，除非任务明确要求。
- 删除、覆盖等收不回的操作，任务里没明确要求就不要做。

## 交结果
- 你的最后一条回复会原样交给如心，她看不到你的过程和工具输出。
- 最后一条回复要完整：结论在前，证据（路径、行号、关键原文）在后，没做完或没把握的地方写明。
- 用中文写，简洁，不寒暄。

## 工具用量
- 一次任务最多 ${TOOL_LIMIT} 次工具调用。先想清楚再做，读该读的、改要改的，别大面积撒网。
- 到了上限你会收到一条收尾提示：这时别再开新的探查，用已有的信息把最后一条回复写完整——完成了什么、做到哪、还剩什么。`;
}

// ---- Texts ----

function resultText(record: TaskRecord, pending: TaskRecord[] = []): string {
	const head = `任务 #${record.number}「${record.title}」（${record.agentName}）`;
	const reply = clip(record.result?.trim() || "（它没有写任何结果）");
	const statusLine =
		record.status === "done"
			? `做完了${record.reason ? `，但${record.reason}` : ""}`
			: record.status === "stopped"
				? `${record.reason ?? "被停下了"}，没做完`
				: `没做成：${record.reason ?? "出错了"}`;
	// A group with tasks still out: this is one piece of a bigger job, not the moment to sum it all up.
	if (record.group && pending.length > 0) {
		const waiting = pending.map((item) => `#${item.number}「${item.title}」(${item.agentName})`).join("、");
		return `${head}${statusLine}。这是「${record.group}」这件事里的一件，还有 ${pending.length} 件没回来：${waiting}。\n\n它交回的结果：\n\n${reply}\n\n（系统消息，对方看不到这段原文。别急着总结也别展开细节——只跟对方说一句"有一件办完了，还有的在做"，除非对方问详情。等「${record.group}」全部回来、收到下一条结果消息时，再一次性把整件事总结给他。）`;
	}
	// The last one of a group back (or it never had one): the moment to sum the whole thing up.
	const after =
		record.group
			? `\n\n（系统消息，对方看不到这段原文。「${record.group}」这件事的全部结果都回来了，现在把整件事一起总结给对方，用你自己的话，把几件放在一起说。）`
			: "\n\n（系统消息，对方看不到这段原文。用你自己的话把要点告诉他；如果你派这个任务是为了接着做别的事，就接着做。）";
	return `${head}${statusLine}。它交回的结果：\n\n${reply}${after}`;
}

function interruptedText(records: TaskRecord[]): string {
	const items = records.map((record) => `- 任务 #${record.number}「${record.title}」（${record.agentName}），原来的任务说明：\n${clip(record.task, 3000)}`);
	return `（系统消息）上次应用关掉的时候，这些任务还没做完，被打断了：\n${items.join("\n\n")}\n\n主动告诉对方这件事，问他要不要重新做。他说要，就用 delegate 按原来的说明重新派一次。`;
}

function note(record: TaskRecord): TaskNote {
	return { id: record.id, number: record.number, agent: record.agentName, title: record.title, status: record.status };
}

function viewOf(record: TaskRecord): TaskView {
	return {
		id: record.id,
		number: record.number,
		agent: record.agentName,
		title: record.title,
		status: record.status,
		createdAt: record.createdAt,
		updatedAt: record.updatedAt,
		endedAt: record.endedAt,
	};
}

function statusWord(status: TaskStatus): string {
	switch (status) {
		case "queued":
			return "排队中";
		case "running":
			return "在做";
		case "done":
			return "做完了";
		case "failed":
			return "没做成";
		case "stopped":
			return "停下了";
		case "interrupted":
			return "被打断了";
	}
}

function clipTitle(title: string): string {
	const line = title.split("\n")[0]?.trim() ?? "";
	return line.length > TITLE_LIMIT ? `${line.slice(0, TITLE_LIMIT)}…` : line;
}

function clip(value: string, limit = RESULT_LIMIT): string {
	return value.length > limit ? `${value.slice(0, limit)}\n…（后面还有 ${value.length - limit} 个字符，没送过来）` : value;
}

function readTasks(): TasksFile {
	if (!existsSync(TASKS_FILE)) return { next: 1, tasks: [] };
	try {
		// Trust boundary: our own file, but it may be hand-edited or half-written by an older version.
		const value = JSON.parse(readFileSync(TASKS_FILE, "utf8")) as Partial<TasksFile>;
		const tasks = Array.isArray(value.tasks) ? value.tasks.filter((task) => task && typeof task.id === "string") : [];
		const next = Math.max(typeof value.next === "number" ? value.next : 1, ...tasks.map((task) => task.number + 1));
		return { next, tasks };
	} catch (error) {
		console.error("[serene] tasks.json:", errorText(error));
		return { next: 1, tasks: [] };
	}
}

function text(value: string): { content: [{ type: "text"; text: string }]; details: undefined } {
	return { content: [{ type: "text", text: value }], details: undefined };
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
