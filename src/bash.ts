// 如心's bash: the built-in tool re-registered under the same name, with a card the user can open, a wait limit that
// turns a slow command into a background one, a hard timeout, and a status tool so she can check on it while it runs.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import {
	defineTool,
	type ExtensionFactory,
	getShellConfig,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const WORK_DIR = homedir();

/** How long a tool call waits for the command; past that it keeps running in the background and 如心 gets told so. */
export const WAIT_LIMIT_MS = 60 * 1000;
/** A command is killed after this, unless the user agreed to a longer run. */
export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
/** Hard ceiling for the user-agreed extension; past that the command dies no matter what. */
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
/** How much of the output the model and the page see; the whole thing stays in the run record. */
const OUTPUT_LIMIT = 50_000;
/** How much of the output each streaming update carries to the page. */
const STREAM_TAIL = 2_000;

/** What the page knows about one run of a command, as it happens and from the session file. */
export interface BashRun {
	/** The session's toolCallId; the card the page shows and the run record find each other with it. */
	id: string;
	command: string;
	/** Combined stdout and stderr, as far as it goes. */
	output: string;
	/** Epoch ms when the command started; the page counts the elapsed time from it. */
	startedAt: number;
	/** When the run ended, and how: the exit code, a timeout, an abort. */
	endedAt?: number;
	end?: "done" | "timeout" | "aborted";
	exitCode?: number;
}

/** What happens as a command runs, and once it is over. */
export interface BashEvents {
	/** A run started, printed more, or ended; the page shows and updates its card from these. */
	updated(run: BashRun): void;
	/** A background run finished: the text goes to 如心 as a message that starts a turn when she is idle. */
	delivered(text: string, runId: string): void;
}

/** A run in this process, with the pieces only the server side needs. */
interface Live {
	run: BashRun;
	/** Kills the process tree: on the hard deadline, or when the turn is aborted. */
	stop(): void;
	/** The hard deadline, movable by extend_bash. */
	deadline: number;
	/** The wait-limit timer, cleared when the command ends before it fires. */
	wait?: ReturnType<typeof setTimeout>;
}

/** Every run of this process; the run the page and the status tool read. Ended ones stay until they are too old. */
const live = new Map<string, Live>();
/** How many ended runs stay findable for bash_status; older ones go. */
const KEEP_ENDED = 20;

/** Drops the oldest ended runs past KEEP_ENDED. */
function pruneEnded(): void {
	const ended = [...live.entries()].filter(([, record]) => record.run.endedAt);
	for (const [key] of ended.slice(0, Math.max(0, ended.length - KEEP_ENDED))) live.delete(key);
}

/** Kills every command this process left running: background ones outlived their tool call and would go orphaned. */
export function killRunning(): void {
	for (const record of live.values()) if (!record.run.endedAt) record.stop();
}

export function bashExtension(events: BashEvents): ExtensionFactory {
	return (pi) => {
		pi.registerTool(
			defineTool({
				name: "bash",
				label: "跑命令",
				description: `在你电脑上跑一条 shell 命令，拿到输出和退出码。输出太长会截断，只给最后 ${OUTPUT_LIMIT} 个字符。
- 一次调用最多等 ${WAIT_LIMIT_MS / 1000} 秒。到时还没结束，命令转到后台继续跑，你先接着做别的、跟对方说话；它一结束，结果会自动送到你这里，就算那时你已经说完话了也一样。
- 命令最多跑 ${DEFAULT_TIMEOUT_MS / 60000} 分钟，到时会被终止。要跑更久，先用 ask_user 跟对方说清这条命令为什么需要这么久、问对方同不同意，同意了再带 timeout 参数（秒，从命令开始算的总时长）。
- 查后台命令的进度用 ${BASH_STATUS}；要延长它的时限，同样必须先经对方同意，再用 ${EXTEND_TOOL}。`,
				parameters: Type.Object({
					command: Type.String({ description: "要执行的命令" }),
					timeout: Type.Optional(
						Type.Number({ description: "命令的最长运行秒数，从命令开始算；超过默认时限的值必须先经对方同意" }),
					),
				}),
				async execute(id, params, signal) {
					const asked = params.timeout;
					const timeoutMs = Math.min(
						Number.isFinite(asked) && asked !== undefined && asked > 0 ? asked * 1000 : DEFAULT_TIMEOUT_MS,
						MAX_TIMEOUT_MS,
					);
					return startRun(id, params.command, timeoutMs, signal, events);
				},
			}),
		);

		pi.registerTool(
			defineTool({
				name: BASH_STATUS,
				label: "看命令进度",
				description:
					"查看一条 bash 命令现在的状态：还在跑还是结束了、跑了多久、退出码、最新输出。主要查转到后台的命令，也能查这次会话里更早的命令。",
				parameters: Type.Object({
					id: Type.Optional(Type.String({ description: "命令的运行编号，调用 bash 时返回的那个；不写就查最近一条还在跑的" })),
				}),
				async execute(_id, params) {
					const record = find(params.id);
					return text(record ? describe(record.run) : "没找到这条命令的运行记录。");
				},
			}),
		);

		pi.registerTool(
			defineTool({
				name: EXTEND_TOOL,
				label: "延长命令时限",
				description: `给一条还在跑的命令延长最长运行时间。延长前必须先用 ask_user 问对方：这条命令是干什么的、为什么还要跑这么久、同不同意继续。对方同意了才能调用，并且 seconds 不许超过说定的时长。`,
				parameters: Type.Object({
					id: Type.Optional(Type.String({ description: "命令的运行编号；不写就指最近一条还在跑的" })),
					seconds: Type.Number({ description: "延长到从命令开始算的总秒数，最多 86400" }),
				}),
				async execute(_id, params) {
					const record = find(params.id);
					if (!record || record.run.endedAt) return text("没找到这条还在跑的命令，可能已经结束了。");
					record.deadline = Math.min(record.run.startedAt + params.seconds * 1000, record.run.startedAt + MAX_TIMEOUT_MS);
					return text(
						`好了，命令 ${record.run.id} 现在最多跑到开始后 ${Math.round((record.deadline - record.run.startedAt) / 60000)} 分钟，到时还没结束就会被终止。`,
					);
				},
			}),
		);
	};
}

export const BASH_STATUS = "bash_status";
export const EXTEND_TOOL = "extend_bash";
/** This module's tools: the approval gate lets them run without asking again, bash itself asks there like before. */
export const BASH_TOOLS = [BASH_STATUS, EXTEND_TOOL] as const;

/** Runs one command; resolves when it ends, or when the wait limit turns it into a background run. */
function startRun(
	id: string,
	command: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
	events: BashEvents,
): Promise<ToolResult> {
	const run: BashRun = { id, command, output: "", startedAt: Date.now() };
	const shell = getShellConfig();
	const child = spawn(shell.shell, [...shell.args, command], {
		cwd: WORK_DIR,
		detached: true,
		env: shellEnv(),
		stdio: ["ignore", "pipe", "pipe"],
	});
	const record: Live = {
		run,
		deadline: run.startedAt + timeoutMs,
		stop: () => {
			killTree(child);
		},
	};
	live.set(id, record);
	events.updated(run);

	// The hard deadline, checked when output arrives and when the child leaves; extend_bash moves it.
	const watchdog = setInterval(() => {
		if (Date.now() < record.deadline) return;
		record.stop();
	}, 5000);

	return new Promise((resolve) => {
		let timedOut = false;
		let aborted = false;
		let output = "";

		const onData = (data: Buffer) => {
			output = (output + clean(data.toString("utf8"))).slice(-OUTPUT_LIMIT);
			run.output = output;
			events.updated({ ...run, output: run.output.slice(-STREAM_TAIL) });
		};
		child.stdout?.on("data", onData);
		child.stderr?.on("data", onData);

		const stop = () => {
			aborted = true;
			record.stop();
		};
		if (signal) {
			if (signal.aborted) stop();
			else signal.addEventListener("abort", stop, { once: true });
		}

		const finish = (end: "done" | "timeout" | "aborted", exitCode: number | undefined) => {
			clearInterval(watchdog);
			if (record.wait) clearTimeout(record.wait);
			run.endedAt = Date.now();
			run.end = end;
			run.exitCode = exitCode;
			events.updated(run);
			resolve(resultFor(run));
			// A run that outlived the wait limit reports to 如心 once it is over, even if her turn ended long ago.
			if (run.endedAt - run.startedAt > WAIT_LIMIT_MS) events.delivered(deliveryFor(run), run.id);
			pruneEnded();
		};

		// The wait limit: the tool call returns, the command keeps going in the background.
		record.wait = setTimeout(() => {
			resolve(backgroundResult(run));
		}, WAIT_LIMIT_MS);

		child.once("error", (error) => {
			run.output = (run.output + `\n${error.message}`).trim();
			finish("aborted", undefined);
		});
		child.once("exit", (code, signalCode) => {
			if (aborted) {
				finish("aborted", undefined);
				return;
			}
			if (Date.now() >= record.deadline) {
				timedOut = true;
				run.output = (run.output + `\n[跑了 ${Math.round((Date.now() - run.startedAt) / 1000)} 秒，超过时限被终止了]`).trim();
				// A signal-killed shell has no exit code; the convention keeps it from reading as success.
				finish("timeout", code ?? 128);
				return;
			}
			void signalCode;
			finish("done", code ?? 1);
		});
		void timedOut;
	});
}

/** What the model sees when the command went to the background: what to do next, not output it cannot use yet. */
function backgroundResult(run: BashRun): ToolResult {
	return {
		content: [
			{
				type: "text",
				text: `这条命令 ${WAIT_LIMIT_MS / 1000} 秒还没跑完，已经转到后台继续跑了。你先做别的、先跟对方说，不用干等。想知道它跑到哪了就调 ${BASH_STATUS}，编号 ${run.id}。它一结束，结果会自动送到你这里。`,
			},
		],
		details: { run: run.id },
	};
}

/** What the model sees when a command finished within the wait limit; the details rebuild the page's card. */
function resultFor(run: BashRun): ToolResult {
	return {
		content: [{ type: "text", text: describe(run) }],
		details: { card: cardOf(run) },
		isError: run.exitCode !== 0,
	};
}

/** The run as the session file keeps it: what the page needs to draw its card again after a reload. */
export function cardOf(run: BashRun): BashRun {
	return {
		id: run.id,
		command: run.command,
		output: run.output.slice(-STREAM_TAIL * 5),
		startedAt: run.startedAt,
		endedAt: run.endedAt,
		end: run.end,
		exitCode: run.exitCode,
	};
}

/** The message 如心 gets when a background run is over. */
function deliveryFor(run: BashRun): string {
	return `（后台命令结束了，${run.command.slice(0, 80)}）\n${describe(run)}`;
}

/** One run as the status tool tells it: state, elapsed time, exit code and the output's tail. */
function describe(run: BashRun): string {
	const state = run.endedAt
		? run.end === "done"
			? `结束了，退出码 ${run.exitCode}`
			: run.end === "timeout"
				? "超过时限被终止了"
				: "被中止了"
		: "还在后台跑";
	const seconds = Math.round(((run.endedAt ?? Date.now()) - run.startedAt) / 1000);
	const head = `命令 ${run.id}：${state}，跑了 ${seconds} 秒。`;
	const tail = run.output.slice(-OUTPUT_LIMIT);
	if (!tail) return `${head}还没有输出。`;
	const clipped = tail.length >= OUTPUT_LIMIT ? `（只显示最后 ${OUTPUT_LIMIT} 个字符）\n` : "";
	return `${head}${clipped}${tail}`;
}

/** The run a status or extend call means: by id, else the most recent one still going, else the most recent one. */
function find(id: string | undefined): Live | undefined {
	if (id) return live.get(id);
	const going = [...live.values()].filter((record) => !record.run.endedAt);
	return going.at(-1) ?? [...live.values()].at(-1);
}

function text(value: string): ToolResult {
	return { content: [{ type: "text", text: value }], details: undefined };
}

type ToolResult = { content: [{ type: "text"; text: string }]; details: unknown; isError?: boolean };

/** The child's environment: the server's, which is what the built-in bash passes on. */
function shellEnv(): NodeJS.ProcessEnv {
	return { ...process.env };
}

/** Kills a child and everything it spawned: the negative pgid catches the whole tree on macOS. */
function killTree(child: ReturnType<typeof spawn>): void {
	if (!child.pid) return;
	try {
		process.kill(-child.pid, "SIGTERM");
	} catch {
		// The group is gone already, or the child never became one.
		try {
			child.kill("SIGTERM");
		} catch {
			// Already dead; the exit event is what ends the run.
		}
	}
}

/** Strips the control characters that wreck display and storage; what the built-in bash sanitizes away too. */
function clean(chunk: string): string {
	// eslint-disable-next-line no-control-regex
	return chunk.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFF9-\uFFFB]/g, "");
}
