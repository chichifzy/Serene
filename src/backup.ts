// 设置 > 记忆: exports chosen parts of what 如心 keeps (the chat with her, her memory files, her chats with agents)
// into one zip, and brings chosen parts of such a zip back. What an import would replace is first copied to
// DATA_DIR/backups/<time>, so nothing is lost by importing the wrong thing.
//
// The zip holds manifest.json and one folder per part:
//   chat/sessions/*.jsonl          如心's main session files (SESSIONS_DIR)
//   chat/sessions/clones/*         her clones: their session files, clones.json, status cards and drafts (CLONES_DIR)
//   memory/*.md                    core.md and the diaries (MEMORY_DIR)
//   agents/tasks.json              the task list, sessionFile as "sessions/<file>"
//   agents/sessions/*.jsonl        the tasks' session files
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type { TaskRecord } from "./delegation.ts";
import { TASK_SESSIONS_DIR, TASKS_FILE } from "./delegation.ts";
import { CLONES_DIR } from "./clones.ts";
import { DATA_DIR, SESSIONS_DIR } from "./config.ts";
import { MEMORY_DIR } from "./memory.ts";
import { checkZip } from "./skills.ts";

const run = promisify(execFile);

export const PARTS = ["chat", "memory", "agents"] as const;
export type Part = (typeof PARTS)[number];

const BACKUPS_DIR = join(DATA_DIR, "backups");
const STAGING_PREFIX = ".import-";
const FORMAT = 1;
/** A backup holds long chats; far more than a skill zip, still a cap against a zip bomb. */
const LIMITS = { entries: 20_000, unpackedBytes: 2 * 1024 * 1024 * 1024 };
const SESSION_NAME = /^[\w.-]+\.jsonl$/;
/** What the clones folder may hold; anything else in a zip is left out. */
const CLONE_NAME = /^([\w.-]+\.jsonl|clones\.json|cards\.json|[0-9a-f]{12}\.draft\.json)$/;
const MEMORY_NAME = /^(core|\d{4}-\d{2}-\d{2}-serene)\.md$/;

/** What one part holds, for the option rows of the export and import dialogs. */
export interface PartSummary {
	part: Part;
	/** Messages for chat, files for memory, tasks for agents. */
	count: number;
	/** Diary days, for memory; whether core.md is there. */
	days?: number;
	core?: boolean;
	bytes: number;
	from?: number;
	to?: number;
}

interface Manifest {
	app: "serene";
	format: number;
	exportedAt: number;
	parts: Part[];
}

/** An unpacked zip waiting for the user to pick what to import from it. */
interface Staged {
	id: string;
	dir: string;
	name: string;
	exportedAt: number;
	parts: PartSummary[];
}

let staged: Staged | undefined;

export function isPart(value: unknown): value is Part {
	return typeof value === "string" && (PARTS as readonly string[]).includes(value);
}

// ---- What is there ----

/** The three parts as they are on this Mac now. */
export function localSummary(): PartSummary[] {
	return [chatSummary(SESSIONS_DIR), memorySummary(MEMORY_DIR), agentsSummary(TASKS_FILE, TASK_SESSIONS_DIR)];
}

function chatSummary(dir: string): PartSummary {
	const summary: PartSummary = { part: "chat", count: 0, bytes: 0 };
	for (const file of filesIn(dir, SESSION_NAME)) {
		summary.bytes += statSync(file).size;
		for (const line of readFileSync(file, "utf8").split("\n")) {
			if (!line.includes('"type":"message"')) continue;
			let entry: { type?: unknown; timestamp?: unknown; message?: { role?: unknown } };
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			const role = entry.message?.role;
			if (entry.type !== "message" || (role !== "user" && role !== "assistant")) continue;
			summary.count++;
			widen(summary, typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN);
		}
	}
	return summary;
}

function memorySummary(dir: string): PartSummary {
	const summary: PartSummary = { part: "memory", count: 0, bytes: 0, days: 0, core: false };
	for (const file of filesIn(dir, MEMORY_NAME)) {
		summary.count++;
		summary.bytes += statSync(file).size;
		const day = /^(\d{4}-\d{2}-\d{2})-serene\.md$/.exec(basename(file))?.[1];
		if (day) {
			summary.days = (summary.days ?? 0) + 1;
			widen(summary, new Date(`${day}T12:00:00`).getTime());
		} else {
			summary.core = true;
		}
	}
	return summary;
}

function agentsSummary(tasksFile: string, sessionsDir: string): PartSummary {
	const summary: PartSummary = { part: "agents", count: 0, bytes: 0 };
	const tasks = readTaskList(tasksFile);
	summary.count = tasks.length;
	for (const task of tasks) {
		widen(summary, task.createdAt);
		const file = task.sessionFile && join(sessionsDir, basename(task.sessionFile));
		if (file && existsSync(file)) summary.bytes += statSync(file).size;
	}
	return summary;
}

function widen(summary: PartSummary, at: number): void {
	if (!Number.isFinite(at) || at <= 0) return;
	summary.from = summary.from === undefined ? at : Math.min(summary.from, at);
	summary.to = summary.to === undefined ? at : Math.max(summary.to, at);
}

// ---- Export ----

/** Writes the chosen parts into a zip at `target`; returns what went in. */
export async function exportTo(target: string, parts: Part[]): Promise<PartSummary[]> {
	if (parts.length === 0) throw new Error("至少选一项");
	const scratch = mkdtempSync(join(tmpdir(), "serene-export-"));
	try {
		if (parts.includes("chat")) {
			copyMatching(SESSIONS_DIR, join(scratch, "chat", "sessions"), SESSION_NAME);
			if (existsSync(CLONES_DIR)) copyMatching(CLONES_DIR, join(scratch, "chat", "sessions", "clones"), CLONE_NAME);
		}
		if (parts.includes("memory")) copyMatching(MEMORY_DIR, join(scratch, "memory"), MEMORY_NAME);
		if (parts.includes("agents")) {
			const out = join(scratch, "agents");
			mkdirSync(join(out, "sessions"), { recursive: true });
			const tasks = readTaskList(TASKS_FILE).map((task) => {
				const file = task.sessionFile && join(TASK_SESSIONS_DIR, basename(task.sessionFile));
				if (!file || !existsSync(file)) return { ...task, sessionFile: undefined };
				copyKeepingTime(file, join(out, "sessions", basename(file)));
				return { ...task, sessionFile: `sessions/${basename(file)}` };
			});
			writeFileSync(join(out, "tasks.json"), `${JSON.stringify({ tasks }, null, 2)}\n`);
		}
		const manifest: Manifest = { app: "serene", format: FORMAT, exportedAt: Date.now(), parts };
		writeFileSync(join(scratch, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

		const zipped = join(scratch, "out.zip");
		const entries = ["manifest.json", ...parts.filter((part) => existsSync(join(scratch, part)))];
		await run("zip", ["-q", "-r", "-X", zipped, ...entries], { cwd: scratch });
		// The chosen place may be on another volume, where a rename would fail.
		copyFileSync(zipped, target);
		return summarize(scratch).filter((summary) => parts.includes(summary.part));
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

function copyMatching(from: string, to: string, name: RegExp): void {
	mkdirSync(to, { recursive: true });
	for (const file of filesIn(from, name)) copyKeepingTime(file, join(to, basename(file)));
}

/** The zip keeps each file's time, and the newest chat file is the conversation that opens; so the copy keeps it too. */
function copyKeepingTime(from: string, to: string): void {
	copyFileSync(from, to);
	const { atime, mtime } = statSync(from);
	utimesSync(to, atime, mtime);
}

// ---- Import ----

/** Unpacks a zip picked for import and says what is in it; the parts are imported by importStaged(). */
export async function stage(zipPath: string): Promise<Omit<Staged, "dir">> {
	discardStaged();
	if (!zipPath.toLowerCase().endsWith(".zip")) throw new Error("要选一个 .zip 文件");
	await checkZip(zipPath, LIMITS);
	const dir = mkdtempSync(join(DATA_DIR, STAGING_PREFIX));
	try {
		await run("unzip", ["-qq", "-o", zipPath, "-d", dir, "-x", "__MACOSX/*"]);
		const manifest = readManifest(join(dir, "manifest.json"));
		const parts = summarize(dir).filter((summary) => manifest.parts.includes(summary.part));
		staged = { id: randomBytes(8).toString("hex"), dir, name: basename(zipPath), exportedAt: manifest.exportedAt, parts };
		const { dir: _dir, ...view } = staged;
		return view;
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

/** Drops the unpacked zip, and any left by an earlier run that quit before importing. */
export function discardStaged(): void {
	staged = undefined;
	if (!existsSync(DATA_DIR)) return;
	for (const name of readdirSync(DATA_DIR)) {
		if (name.startsWith(STAGING_PREFIX)) rmSync(join(DATA_DIR, name), { recursive: true, force: true });
	}
}

/** What the caller does around an import: the chat session is closed before its files change. */
export interface ImportHooks {
	/** Tasks of these ids are queued or running here, or still have a follow-up on its way. */
	openTask: (id: string) => boolean;
	importTasks: (records: TaskRecord[]) => void;
}

export interface ImportResult {
	imported: Partial<Record<Part, number>>;
	/** Tasks left alone because they are still at work here. */
	skippedTasks: number;
	/** Where what was replaced went; undefined when nothing was. */
	backupDir?: string;
}

/**
 * Imports the chosen parts of the staged zip. Chat replaces the current conversation (the caller has closed it);
 * memory files and tasks of the same name or id are replaced, the others kept.
 */
export function importStaged(id: string, parts: Part[], hooks: ImportHooks): ImportResult {
	if (!staged || staged.id !== id) throw new Error("这个压缩包已经过期了，重新选一次吧");
	const available = new Set(staged.parts.map((summary) => summary.part));
	const chosen = parts.filter((part) => available.has(part));
	if (chosen.length === 0) throw new Error("至少选一项");
	const dir = staged.dir;
	const backupDir = join(BACKUPS_DIR, stamp());
	let backedUp = false;
	const keep = (from: string, as: string) => {
		if (!existsSync(from)) return;
		mkdirSync(join(backupDir, as, ".."), { recursive: true });
		cpSync(from, join(backupDir, as), { recursive: true });
		backedUp = true;
	};
	const result: ImportResult = { imported: {}, skippedTasks: 0 };

	if (chosen.includes("chat")) {
		const files = filesIn(join(dir, "chat", "sessions"), SESSION_NAME);
		keep(SESSIONS_DIR, "sessions");
		// Moved aside as a whole: the conversation that opens next is the newest file, and that has to be the import.
		rmSync(SESSIONS_DIR, { recursive: true, force: true });
		mkdirSync(SESSIONS_DIR, { recursive: true });
		for (const file of files) moveKeepingTime(file, join(SESSIONS_DIR, basename(file)));
		// The clones go with the conversation they split off from; an older zip without them leaves none.
		const clones = filesIn(join(dir, "chat", "sessions", "clones"), CLONE_NAME);
		if (clones.length) mkdirSync(CLONES_DIR, { recursive: true });
		for (const file of clones) moveKeepingTime(file, join(CLONES_DIR, basename(file)));
		result.imported.chat = files.length;
	}

	if (chosen.includes("memory")) {
		const files = filesIn(join(dir, "memory"), MEMORY_NAME);
		keep(MEMORY_DIR, "memory");
		mkdirSync(MEMORY_DIR, { recursive: true, mode: 0o700 });
		for (const file of files) moveKeepingTime(file, join(MEMORY_DIR, basename(file)));
		result.imported.memory = files.length;
	}

	if (chosen.includes("agents")) {
		const records: TaskRecord[] = [];
		const incoming = readTaskList(join(dir, "agents", "tasks.json"));
		const wanted = incoming.filter((record) => !hooks.openTask(record.id));
		result.skippedTasks = incoming.length - wanted.length;
		if (wanted.length) keep(TASKS_FILE, "agents/tasks.json");
		mkdirSync(TASK_SESSIONS_DIR, { recursive: true });
		for (const record of wanted) {
			const name = record.sessionFile ? basename(record.sessionFile) : "";
			const from = name && SESSION_NAME.test(name) ? join(dir, "agents", "sessions", name) : "";
			let sessionFile: string | undefined;
			if (from && existsSync(from)) {
				sessionFile = join(TASK_SESSIONS_DIR, name);
				keep(sessionFile, `agents/sessions/${name}`);
				moveKeepingTime(from, sessionFile);
			}
			// A task that was at work when it was exported is not at work here; 如心 is not told about it again.
			const ended = record.status === "queued" || record.status === "running";
			records.push({
				...record,
				sessionFile,
				status: ended ? "interrupted" : record.status,
				endedAt: ended ? (record.endedAt ?? record.updatedAt) : record.endedAt,
				delivered: true,
			});
		}
		if (records.length) hooks.importTasks(records);
		result.imported.agents = records.length;
	}

	discardStaged();
	if (backedUp) result.backupDir = backupDir;
	return result;
}

// ---- Helpers ----

function summarize(root: string): PartSummary[] {
	const summaries: PartSummary[] = [];
	if (existsSync(join(root, "chat"))) summaries.push(chatSummary(join(root, "chat", "sessions")));
	if (existsSync(join(root, "memory"))) summaries.push(memorySummary(join(root, "memory")));
	if (existsSync(join(root, "agents"))) summaries.push(agentsSummary(join(root, "agents", "tasks.json"), join(root, "agents", "sessions")));
	return summaries;
}

function readManifest(path: string): Manifest {
	let value: Partial<Manifest>;
	try {
		// Trust boundary: a file from a zip the user picked, maybe not ours at all.
		value = JSON.parse(readFileSync(path, "utf8")) as Partial<Manifest>;
	} catch {
		throw new Error("这不是如心导出的压缩包");
	}
	if (value.app !== "serene") throw new Error("这不是如心导出的压缩包");
	if (typeof value.format !== "number" || value.format > FORMAT) throw new Error("这个压缩包是新版如心导出的，先更新一下再导入");
	const parts = Array.isArray(value.parts) ? value.parts.filter(isPart) : [];
	return { app: "serene", format: value.format, exportedAt: typeof value.exportedAt === "number" ? value.exportedAt : 0, parts };
}

/** Task records as a tasks.json holds them, the ones that are not well-formed left out. */
function readTaskList(path: string): TaskRecord[] {
	if (!existsSync(path)) return [];
	try {
		const value = JSON.parse(readFileSync(path, "utf8")) as { tasks?: unknown };
		if (!Array.isArray(value.tasks)) return [];
		return value.tasks.filter(
			(task): task is TaskRecord =>
				!!task &&
				typeof task.id === "string" &&
				/^[\w-]{1,64}$/.test(task.id) &&
				typeof task.number === "number" &&
				typeof task.agentId === "string" &&
				typeof task.agentName === "string" &&
				typeof task.title === "string" &&
				typeof task.task === "string" &&
				typeof task.status === "string" &&
				typeof task.createdAt === "number" &&
				typeof task.updatedAt === "number",
		);
	} catch {
		return [];
	}
}

function filesIn(dir: string, name: RegExp): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isFile() && name.test(entry.name))
		.map((entry) => join(dir, entry.name));
}

/** Moves a staged file into place; unzip kept its time, which is how the newest session is found. */
function moveKeepingTime(from: string, to: string): void {
	rmSync(to, { force: true });
	renameSync(from, to);
}

function stamp(): string {
	const now = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}
