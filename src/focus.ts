// What the + button picks. Folders stay in focus until the user removes them: each conversation keeps its own list
// (focusFileOf) and it goes into the system prompt of each of its runs, so removing one really takes it out of 如心's context. Files are attachments of
// one message: their paths travel in that message's text, after a marker the chat strips again.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { focusFileOf } from "./clones.ts";
import { DATA_DIR } from "./config.ts";

export type FocusKind = "folder" | "file";
export type FocusItem = { path: string; kind: FocusKind };
/** A path as the chat shows it: the home directory as ~. */
export type ShownFocus = FocusItem & { shown: string };

const FOCUS_FILE = join(DATA_DIR, "focus.json");
const MAX_ITEMS = 20;
const MAX_PATH = 4096;

/** The paths that exist, as absolute paths with their kind. Trust boundary: the list comes from the page or a file. */
export function focusItems(value: unknown): FocusItem[] {
	if (!Array.isArray(value)) return [];
	const items = new Map<string, FocusItem>();
	for (const raw of value.slice(0, MAX_ITEMS)) {
		if (typeof raw !== "string" || raw.length > MAX_PATH || raw.includes("\0") || raw.includes("\n")) continue;
		if (!isAbsolute(raw)) continue;
		const path = resolve(raw);
		try {
			items.set(path, { path, kind: statSync(path).isDirectory() ? "folder" : "file" });
		} catch {
			// Gone since it was picked, or not readable: nothing to point her at.
		}
	}
	return [...items.values()];
}

export function shownPath(path: string): string {
	const home = homedir();
	if (path === home) return "~";
	return path.startsWith(home + sep) ? "~" + path.slice(home.length) : path;
}

export function shown(items: FocusItem[]): ShownFocus[] {
	return items.map((item) => ({ ...item, shown: shownPath(item.path) }));
}

// ---- Pasted images ----

/** Where pasted screenshots land; the message only carries the path. */
const PASTED_DIR = join(DATA_DIR, "pasted");
const PASTE_MAX_BYTES = 20 * 1024 * 1024;

/**
 * Stores one image from the composer's paste event. `image` is { data: base64, mimeType } from the page;
 * a png screenshot the system renames to "jpeg" (or the like) is re-sealed under the sniffed type. The
 * name says which message it goes with: pasted-YYYYMMDD-HHMMSS-<n>.<ext>.
 */
export function savePastedImage(image: unknown): FocusItem {
	const value = image as { data?: unknown; mimeType?: unknown };
	if (!value || typeof value.data !== "string" || !/^image\/(png|jpeg|gif|webp|bmp)$/.test(String(value.mimeType))) {
		throw new Error("只收 png、jpg、gif、webp、bmp 图片");
	}
	let buffer: Buffer;
	try {
		buffer = Buffer.from(value.data, "base64");
	} catch {
		throw new Error("图片数据不对");
	}
	if (buffer.length === 0) throw new Error("图片是空的");
	if (buffer.length > PASTE_MAX_BYTES) throw new Error("图太大了，超过 20MB");
	const sniffed = sniffImage(buffer);
	// The declared type can lie; trust the bytes. Not any image we take: refuse rather than store junk.
	const mimeType = sniffed;
	if (!mimeType) throw new Error("这好像不是一张图片");
	const ext = mimeType === "image/png" ? "png" : mimeType === "image/gif" ? "gif" : mimeType === "image/webp" ? "webp" : mimeType === "image/bmp" ? "bmp" : "jpg";
	mkdirSync(PASTED_DIR, { recursive: true });
	const now = new Date();
	const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}-${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`;
	for (let n = 1; n <= 99; n++) {
		const path = join(PASTED_DIR, `pasted-${stamp}-${n}.${ext}`);
		try {
			// O_EXCL: the second paste within the same second gets the next number.
			writeFileSync(path, buffer, { flag: "wx" });
			return { path, kind: "file" };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
	throw new Error("这一秒贴的图太多了");
}

/** What the bytes actually are, by magic numbers; undefined when it is no image we take. */
function sniffImage(buffer: Buffer): string | undefined {
	if (buffer.length < 12) return undefined;
	if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
	if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
	if (buffer.subarray(0, 6).equals(Buffer.from("GIF87a")) || buffer.subarray(0, 6).equals(Buffer.from("GIF89a"))) return "image/gif";
	if (buffer.subarray(0, 4).equals(Buffer.from("RIFF")) && buffer.subarray(8, 12).equals(Buffer.from("WEBP"))) return "image/webp";
	if (buffer.subarray(0, 2).equals(Buffer.from("BM"))) return "image/bmp";
	return undefined;
}

// ---- Folders in focus ----
// Each conversation has its own: the main one in focus.json, a clone next to its session (focusFileOf).

const focused = new Map<string, FocusItem[]>();

/** The folders in focus of conversation `conv` that still exist. */
export function focusedFolders(conv: string): FocusItem[] {
	let folders = focused.get(conv);
	if (folders === undefined) {
		const file = focusFileOf(conv);
		let raw: unknown = [];
		try {
			// Trust boundary: a file the user may have edited by hand.
			if (existsSync(file)) raw = JSON.parse(readFileSync(file, "utf8"));
		} catch {
			raw = [];
		}
		folders = focusItems(raw).filter((item) => item.kind === "folder");
		focused.set(conv, folders);
	}
	return folders;
}

function saveFolders(conv: string, next: FocusItem[]): FocusItem[] {
	const folders = next.slice(0, MAX_ITEMS);
	const file = focusFileOf(conv);
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeFileSync(file, `${JSON.stringify(folders.map((item) => item.path), null, "\t")}\n`, { mode: 0o600 });
	chmodSync(file, 0o600);
	focused.set(conv, folders);
	return folders;
}

export function addFolders(conv: string, items: FocusItem[]): FocusItem[] {
	const current = focusedFolders(conv);
	const added = items.filter((item) => item.kind === "folder" && !current.some((old) => old.path === item.path));
	return saveFolders(conv, [...current, ...added]);
}

export function removeFolder(conv: string, path: string): FocusItem[] {
	return saveFolders(conv, focusedFolders(conv).filter((item) => item.path !== path));
}

/** A clone split off from `from` starts with the folders `from` has in focus; a blank one starts with none. */
export function copyFolders(from: string, to: string): void {
	const folders = focusedFolders(from);
	if (folders.length) saveFolders(to, folders);
}

/** A clone that is gone leaves no folders behind in the cache (its file goes with removeClone). */
export function forgetFolders(conv: string): void {
	focused.delete(conv);
}

/** Puts the folders in focus at the end of the system prompt of each run; with none, the prompt is left alone. */
export function focusExtension(conv: string): ExtensionFactory {
	return (pi) => {
		pi.on("before_agent_start", (event) => {
			const folders = focusedFolders(conv);
			if (folders.length === 0) return undefined;
			const block = [
				"## 对方正在关注的文件夹",
				"对方在聊天界面上标了这些文件夹，表示他正在关注这里。他说的“这里”“这个项目”“这些文件”多半指它们。不用主动提起，也不用现在就去读，等他开口再看要不要用。他随时可能取消，以这里列出的为准，之前标过、现在不在这里的就别再当成他关注的。",
				...folders.map((item) => `- ${item.path}`),
			].join("\n");
			return { systemPrompt: `${event.systemPrompt}\n\n${block}` };
		});
	};
}

/**
 * Folders picked before focus.json existed were told to 如心 as hidden "serene-focus" messages in the session. They
 * move to the list, where they can be removed, and the messages leave her context (the session file keeps them).
 */
export function migrateFocusMessages(conv: string, sessionManager: SessionManager): void {
	const branch = sessionManager.getBranch();
	const edited = new Set(branch.flatMap((entry) => (entry.type === "context_edit" ? [entry.targetId] : [])));
	const paths: string[] = [];
	for (const entry of branch) {
		if (entry.type !== "custom_message" || entry.customType !== "serene-focus" || edited.has(entry.id)) continue;
		const items = (entry.details as { items?: { path?: unknown }[] } | undefined)?.items ?? [];
		for (const item of items) if (typeof item.path === "string") paths.push(item.path);
		sessionManager.appendContextEdit(entry.id, null);
	}
	if (paths.length) addFolders(conv, focusItems(paths));
}

// ---- Attachments of one message ----

const ATTACHMENT_MARKER = "⟦随这条消息附上的文件⟧";

/** The text 如心 gets for a message with attachments: what the user typed, then one line per path. */
export function withAttachments(text: string, items: FocusItem[]): string {
	if (items.length === 0) return text;
	const lines = items.map((item) => `- ${item.kind === "folder" ? "文件夹" : "文件"}：${item.path}`);
	return `${text}\n\n${ATTACHMENT_MARKER}\n${lines.join("\n")}`.trim();
}

/** Splits a stored user message back into what the user typed and the attachments it carried. */
export function splitAttachments(text: string): { text: string; attachments: ShownFocus[] } {
	const at = text.lastIndexOf(`${ATTACHMENT_MARKER}\n`);
	if (at === -1) return { text, attachments: [] };
	const attachments: ShownFocus[] = [];
	for (const line of text.slice(at + ATTACHMENT_MARKER.length + 1).split("\n")) {
		// Pi adds notes about resized images after a blank line; they are not the user's words.
		if (line.trim() === "") break;
		const m = line.match(/^- (文件夹|文件)：(.+)$/);
		if (!m) return { text, attachments: [] };
		attachments.push({ path: m[2], kind: m[1] === "文件夹" ? "folder" : "file", shown: shownPath(m[2]) });
	}
	return { text: text.slice(0, at).trim(), attachments };
}

// ---- Picking ----

/** The macOS file dialog through osascript, for the page in a browser; the app shows its own panel instead. */
export function chooseWithDialog(kind: FocusKind): Promise<string[]> {
	const what = kind === "folder" ? "folder" : "file";
	const prompt = kind === "folder" ? "选要让如心关注的文件夹" : "选要发给如心的文件";
	return choosePaths(`choose ${what} with prompt "${prompt}" with multiple selections allowed`);
}

/** The macOS save dialog through osascript: where to write a file, or undefined when the user cancels. */
export function chooseSaveTarget(prompt: string, defaultName: string): Promise<string | undefined> {
	// Fixed text from this app; the name only carries digits and the dash, quotes never get in.
	const safe = (text: string) => text.replace(/["\\]/g, "");
	const script = ["activate", `set picked to choose file name with prompt "${safe(prompt)}" default name "${safe(defaultName)}"`, "return POSIX path of picked"];
	return new Promise((done, fail) => {
		const child = spawn("osascript", script.flatMap((line) => ["-e", line]));
		let out = "";
		let err = "";
		child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
		child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
		child.on("error", fail);
		child.on("close", (code) => {
			if (code === 0) return done(out.trim() || undefined);
			if (err.includes("-128")) return done(undefined);
			fail(new Error(err.trim() || "打开保存窗口失败"));
		});
	});
}

/**
 * Runs an AppleScript `choose …` statement (fixed text from this app, never from the page) and returns the POSIX
 * paths picked; an empty list when the user cancels.
 */
export function choosePaths(statement: string): Promise<string[]> {
	const script = [
		"activate",
		// A single-choice dialog returns one alias, not a list; `{} &` makes it a list either way, so the loop below works.
		`set picked to {} & (${statement})`,
		'set out to ""',
		"repeat with p in picked",
		"set out to out & POSIX path of p & linefeed",
		"end repeat",
		"return out",
	];
	return new Promise((done, fail) => {
		const child = spawn("osascript", script.flatMap((line) => ["-e", line]));
		let out = "";
		let err = "";
		child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
		child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
		child.on("error", fail);
		child.on("close", (code) => {
			if (code === 0) return done(out.split("\n").filter((line) => line.length > 0));
			// -128 is "User canceled".
			if (err.includes("-128")) return done([]);
			fail(new Error(err.trim() || "打开选择窗口失败"));
		});
	});
}
