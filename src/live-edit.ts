// The line a write or edit shows while it is still being written: "如心 正在修改 notes.md +20 -13", counting as the arguments stream in.
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { diffLines } from "diff";
import { resolveToolPath, shortPath } from "./changes.ts";

/** One live line as the page shows it; `state` "gone" takes it away (the call failed, was rejected or never ran). */
export interface EditProgress {
	id: string;
	verb: string;
	target: string;
	detail?: string;
	added: number;
	removed: number;
	state: "live" | "gone";
}

/** A diff that takes longer than this is counted roughly instead, so a huge file never stalls the stream. */
const DIFF_TIMEOUT_MS = 50;
/** At most one count per call this often while it streams; the last one always goes out. */
const THROTTLE_MS = 120;

type Args = Record<string, unknown>;

/** Added and removed lines between two texts, the way a line diff counts them. */
export function lineCounts(before: string, after: string): { added: number; removed: number } {
	if (before === after) return { added: 0, removed: 0 };
	const changes = diffLines(before, after, { timeout: DIFF_TIMEOUT_MS });
	if (!changes) return { added: lineCount(after), removed: lineCount(before) };
	let added = 0;
	let removed = 0;
	for (const change of changes) {
		if (change.added) added += change.count;
		else if (change.removed) removed += change.count;
	}
	return { added, removed };
}

function lineCount(text: string): number {
	if (!text) return 0;
	const breaks = text.split("\n").length - 1;
	return text.endsWith("\n") ? breaks : breaks + 1;
}

/** The replacements of an edit call so far, in any shape Pi accepts; a half-streamed one counts with what it has. */
export function editPairs(args: Args): { oldText: string; newText: string }[] {
	const pairs: { oldText: string; newText: string }[] = [];
	const add = (value: unknown) => {
		if (typeof value !== "object" || value === null) return;
		const edit = value as Args;
		const oldText = typeof edit.oldText === "string" ? edit.oldText : "";
		const newText = typeof edit.newText === "string" ? edit.newText : "";
		if (oldText || newText) pairs.push({ oldText, newText });
	};
	if (Array.isArray(args.edits)) args.edits.forEach(add);
	else add(args.edits);
	add(args);
	return pairs;
}

/**
 * Follows write and edit calls from their first streamed argument to their end and sends their live line.
 * `before` reads a file's current text (for write, whose count is against the whole file).
 */
export class LiveEdits {
	private readonly calls = new Map<string, {
		name: string;
		args: Args;
		before?: string;
		reading?: Promise<void>;
		sentAt: number;
		timer?: ReturnType<typeof setTimeout>;
		last?: string;
	}>();

	private readonly cwd: string;
	private readonly send: (progress: EditProgress) => void;
	private readonly read: (file: string) => Promise<string | undefined>;

	constructor(cwd: string, send: (progress: EditProgress) => void, read: (file: string) => Promise<string | undefined> = readText) {
		this.cwd = cwd;
		this.send = send;
		this.read = read;
	}

	/** The call's arguments as they stand now: while streaming, and once more when it starts running. */
	update(id: string, name: string, args: unknown): void {
		if (name !== "write" && name !== "edit") return;
		const input = typeof args === "object" && args !== null ? (args as Args) : {};
		let call = this.calls.get(id);
		if (!call) {
			call = { name, args: input, sentAt: 0 };
			this.calls.set(id, call);
		}
		call.args = input;
		const path = typeof input.path === "string" ? input.path : undefined;
		// A write counts against the whole file as it is now; read it once, as soon as the path is complete.
		if (name === "write" && path && !call.reading && typeof input.content === "string") {
			const file = resolveToolPath(path, this.cwd);
			call.reading = this.read(file).then((text) => {
				call.before = text;
				this.schedule(id);
			});
			return;
		}
		this.schedule(id);
	}

	/** The call is over; `ok` false removes its line (the page shows nothing for a call that did not go through). */
	end(id: string, ok: boolean): void {
		const call = this.calls.get(id);
		if (!call) return;
		clearTimeout(call.timer);
		this.calls.delete(id);
		if (!ok && call.last) this.send({ ...JSON.parse(call.last), state: "gone" });
	}

	/** The run stopped: calls that never got to run take their lines away. */
	clear(): void {
		for (const id of [...this.calls.keys()]) this.end(id, false);
	}

	private schedule(id: string): void {
		const call = this.calls.get(id);
		if (!call || call.timer) return;
		const wait = Math.max(0, call.sentAt + THROTTLE_MS - Date.now());
		call.timer = setTimeout(() => {
			call.timer = undefined;
			call.sentAt = Date.now();
			this.flush(id);
		}, wait);
	}

	private flush(id: string): void {
		const call = this.calls.get(id);
		if (!call) return;
		const path = typeof call.args.path === "string" ? call.args.path : undefined;
		if (!path) return;
		let counts: { added: number; removed: number };
		if (call.name === "write") {
			// Until the file is read, a count would be wrong; the read schedules the next one.
			if (!call.reading || !("before" in call)) return;
			counts = lineCounts(call.before ?? "", typeof call.args.content === "string" ? call.args.content : "");
		} else {
			counts = { added: 0, removed: 0 };
			for (const pair of editPairs(call.args)) {
				const part = lineCounts(pair.oldText, pair.newText);
				counts.added += part.added;
				counts.removed += part.removed;
			}
		}
		const full = resolveToolPath(path, this.cwd);
		const creating = call.name === "write" && call.reading !== undefined && call.before === undefined;
		const progress: EditProgress = {
			id,
			verb: call.name === "edit" ? "正在修改" : creating ? "正在新建" : "正在写入",
			target: basename(full),
			detail: shortPath(full),
			...counts,
			state: "live",
		};
		const text = JSON.stringify(progress);
		if (text === call.last) return;
		call.last = text;
		this.send(progress);
	}
}

async function readText(file: string): Promise<string | undefined> {
	try {
		return await readFile(file, "utf8");
	} catch {
		return undefined;
	}
}
