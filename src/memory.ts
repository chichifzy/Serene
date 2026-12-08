// 如心's memory on disk: one core file that is always read, one diary file per day, all capped in length.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./config.ts";

/** Where the memory lives; the user can open and edit these files. */
export const MEMORY_DIR = join(DATA_DIR, ".memory");
const CORE_FILE = join(MEMORY_DIR, "core.md");

/** Length limits, counted in characters (a Chinese character is one). */
export const CORE_LIMIT = 2000;
export const DIARY_LIMIT = 5000;
export const NOTE_LIMIT = 400;
/** A full diary is condensed to this before the new note goes in. */
export const CONDENSED_LIMIT = 3000;
const YESTERDAY_TAIL = 1000;
const RECALL_LIMIT = 3000;
/** A day starts at 04:00, so a talk past midnight still belongs to the evening it started in. */
const DAY_STARTS_AT_HOUR = 4;

const DIARY_NAME = /^(\d{4}-\d{2}-\d{2})-serene\.md$/;

/** The diary day a moment belongs to, as yyyy-mm-dd in local time. */
export function dayKey(at: Date = new Date()): string {
	const shifted = new Date(at.getTime() - DAY_STARTS_AT_HOUR * 3_600_000);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${shifted.getFullYear()}-${pad(shifted.getMonth() + 1)}-${pad(shifted.getDate())}`;
}

let memoryQueue: Promise<unknown> = Promise.resolve();

/**
 * Runs `work` once every memory write before it is done. Writes read the whole file, change it and write it back, so
 * two conversations of hers writing at once would lose one note without this.
 */
export function withMemoryLock<T>(work: () => Promise<T> | T): Promise<T> {
	const run = memoryQueue.then(work, work);
	memoryQueue = run.catch(() => {});
	return run;
}

/** Character count as the limits mean it (code points, so emoji count once). */
export function length(text: string): number {
	return [...text].length;
}

export function readCore(): string {
	return readText(CORE_FILE);
}

/** Replaces the core memory; the caller has checked the limit. */
export function writeCore(text: string): void {
	writeText(CORE_FILE, text.trim() ? `${text.trim()}\n` : "");
}

export function readDiary(day: string): string {
	return readText(diaryFile(day));
}

/** Replaces a day's diary; the caller has checked the limit. */
export function writeDiary(day: string, text: string): void {
	writeText(diaryFile(day), `${text.trim()}\n`);
}

/** The diary text with the note added as a timestamped line, or with a fresh header for a new day. */
export function withNote(diary: string, day: string, note: string, at: Date = new Date()): string {
	const time = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
	const body = diary.trim() || `# ${day}`;
	const line = note.trim().replace(/\s*\n\s*/g, " ");
	// Back-to-back compactions often produce the same sentence; keep the diary free of repeats.
	if (body.split("\n").some((l) => l.replace(/^- \d\d:\d\d /, "") === line)) return body;
	return `${body}\n- ${time} ${line}`;
}

/** The memory section added to every request: core memory, yesterday's tail and today's diary. */
export function memoryBlock(at: Date = new Date()): string {
	const today = dayKey(at);
	const yesterday = dayKey(new Date(at.getTime() - 86_400_000));
	const core = readCore().trim();
	const todayDiary = readDiary(today).trim();
	const yesterdayDiary = tail(readDiary(yesterday).trim(), YESTERDAY_TAIL);
	const parts = [
		"## 记忆内容",
		"下面是你自己记下的东西，不是对方刚说的话。自然地用，别一条条背出来。",
		"",
		"### 核心记忆",
		core || "（还是空的）",
	];
	if (yesterdayDiary) parts.push("", `### 昨天的日记（${yesterday}，只有末尾一段）`, yesterdayDiary);
	parts.push("", `### 今天的日记（${today}）`, todayDiary || "（今天还没写）");
	return parts.join("\n");
}

/** Older diary lines that mention any of the words, newest day first; or one whole day; or the list of days. */
export function recall(query: string, day: string): string {
	if (day) {
		const text = readDiary(day).trim();
		return text ? clip(text, RECALL_LIMIT) : `${day} 没有日记。`;
	}
	const days = diaryDays();
	if (days.length === 0) return "还没有任何日记。";
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length === 0) {
		return `有日记的日子（新的在前）：${days.slice(0, 60).join("、")}`;
	}
	const hits: string[] = [];
	let size = 0;
	for (const key of days) {
		for (const line of readDiary(key).split("\n")) {
			if (line.startsWith("#") || !words.some((word) => line.toLowerCase().includes(word))) continue;
			const hit = `${key} ${line.replace(/^-\s*/, "")}`;
			size += length(hit);
			if (size > RECALL_LIMIT) return `${hits.join("\n")}\n（还有更多，换个更具体的词再找）`;
			hits.push(hit);
		}
	}
	return hits.length > 0 ? hits.join("\n") : "日记里没找到相关的。";
}

/** Days that have a diary, newest first. */
function diaryDays(): string[] {
	if (!existsSync(MEMORY_DIR)) return [];
	return readdirSync(MEMORY_DIR)
		.map((name) => DIARY_NAME.exec(name)?.[1])
		.filter((day): day is string => day !== undefined)
		.sort()
		.reverse();
}

function diaryFile(day: string): string {
	return join(MEMORY_DIR, `${day}-serene.md`);
}

function readText(path: string): string {
	return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function writeText(path: string, text: string): void {
	mkdirSync(MEMORY_DIR, { recursive: true, mode: 0o700 });
	writeFileSync(path, text, { mode: 0o600 });
}

/** The last `limit` characters, starting at a line break so no line is cut in half. */
function tail(text: string, limit: number): string {
	const chars = [...text];
	if (chars.length <= limit) return text;
	const cut = chars.slice(-limit).join("");
	const lineStart = cut.indexOf("\n");
	return `…\n${lineStart >= 0 ? cut.slice(lineStart + 1) : cut}`;
}

function clip(text: string, limit: number): string {
	const chars = [...text];
	return chars.length <= limit ? text : `${chars.slice(0, limit).join("")}\n…（后面还有）`;
}
