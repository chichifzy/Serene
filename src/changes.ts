// File changes: the diff an approval shows before a write or edit, and the 修改记录 card 如心 sends after a run that changed files.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { type ExtensionFactory, isToolCallEventType, type ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { structuredPatch } from "diff";

/** One file's change as the page shows it: unified diff lines (" ", "+", "-", "@@ …"). */
export interface FileChange {
	path: string;
	created: boolean;
	added: number;
	removed: number;
	lines: string[];
	/** Diff lines left out because the diff was too long to show. */
	omitted: number;
}

/** Custom session entry holding one 修改记录 card, so history can show it again. */
export const CHANGES_ENTRY = "serene-changes";

/** The change a write or edit call is about to make; undefined for every other tool. */
export async function plannedChange(event: ToolCallEvent, cwd: string): Promise<FileChange | undefined> {
	if (isToolCallEventType("write", event)) {
		const before = await currentText(resolveToolPath(event.input.path, cwd));
		return diff(event.input.path, before, event.input.content);
	}
	if (isToolCallEventType("edit", event)) {
		const before = await currentText(resolveToolPath(event.input.path, cwd));
		const after = before === undefined ? undefined : applyExact(before, event.input.edits);
		if (before !== undefined && after !== undefined) return diff(event.input.path, before, after);
		// Pi matches some edits loosely (whitespace, quotes); then show each replacement on its own.
		const parts = event.input.edits.map((edit) => diff(event.input.path, edit.oldText, edit.newText));
		return {
			path: event.input.path,
			created: false,
			added: parts.reduce((sum, part) => sum + part.added, 0),
			removed: parts.reduce((sum, part) => sum + part.removed, 0),
			lines: parts.flatMap((part) => part.lines),
			omitted: parts.reduce((sum, part) => sum + part.omitted, 0),
		};
	}
	return undefined;
}

/**
 * Records each file's content before 如心 first writes it in a run and, when the run ends,
 * sends one card with every file that ended up different. Load it after the approval gate,
 * so rejected calls never reach it.
 */
export function changesExtension(send: (files: FileChange[]) => void): ExtensionFactory {
	return (pi) => {
		const originals = new Map<string, { shown: string; before: string | undefined }>();

		pi.on("tool_call", async (event, ctx) => {
			const path = isToolCallEventType("write", event) || isToolCallEventType("edit", event) ? event.input.path : undefined;
			if (path === undefined) return undefined;
			const file = resolveToolPath(path, ctx.cwd);
			if (!originals.has(file)) originals.set(file, { shown: path, before: await currentText(file) });
			return undefined;
		});

		pi.on("agent_end", async () => {
			const files: FileChange[] = [];
			for (const [file, { shown, before }] of originals) {
				const after = await currentText(file);
				if (after !== undefined && after !== before) files.push(diff(shown, before, after));
			}
			originals.clear();
			if (files.length === 0) return;
			pi.appendEntry(CHANGES_ENTRY, { files });
			send(files);
		});
	};
}

const CONTEXT_LINES = 3;
// A whole rewritten file still fits; beyond this the page would choke on one card.
const LINE_LIMIT = 4000;

function diff(path: string, before: string | undefined, after: string): FileChange {
	const patch = structuredPatch(path, path, before ?? "", after, undefined, undefined, { context: CONTEXT_LINES });
	const lines: string[] = [];
	let added = 0;
	let removed = 0;
	for (const hunk of patch.hunks) {
		lines.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
		for (const line of hunk.lines) {
			if (line.startsWith("+")) added++;
			else if (line.startsWith("-")) removed++;
			// "\ No newline at end of file" says nothing a reader needs here.
			if (!line.startsWith("\\")) lines.push(line);
		}
	}
	const omitted = Math.max(0, lines.length - LINE_LIMIT);
	return { path: shortPath(path), created: before === undefined, added, removed, lines: lines.slice(0, LINE_LIMIT), omitted };
}

/** Pi's edit semantics for the exact case: every oldText matches once in the original, replacements don't overlap. */
function applyExact(content: string, edits: ReadonlyArray<{ oldText: string; newText: string }>): string | undefined {
	const spans: { at: number; length: number; text: string }[] = [];
	for (const edit of edits) {
		const at = content.indexOf(edit.oldText);
		if (edit.oldText === "" || at < 0 || content.indexOf(edit.oldText, at + 1) >= 0) return undefined;
		spans.push({ at, length: edit.oldText.length, text: edit.newText });
	}
	spans.sort((a, b) => a.at - b.at);
	let result = "";
	let cursor = 0;
	for (const span of spans) {
		if (span.at < cursor) return undefined;
		result += content.slice(cursor, span.at) + span.text;
		cursor = span.at + span.length;
	}
	return result + content.slice(cursor);
}

/** The file as text, or undefined when it does not exist or cannot be read (the file system is outside our control). */
async function currentText(file: string): Promise<string | undefined> {
	try {
		return await readFile(file, "utf8");
	} catch {
		return undefined;
	}
}

/** Resolves a tool path the way Pi's write and edit tools do: optional leading @, ~ for home, relative to cwd. */
export function resolveToolPath(path: string, cwd: string): string {
	const bare = path.startsWith("@") ? path.slice(1) : path;
	if (bare === "~" || bare.startsWith("~/")) return resolve(homedir(), bare.slice(2));
	return isAbsolute(bare) ? bare : resolve(cwd, bare);
}

export function shortPath(path: string): string {
	const home = homedir();
	if (path === home) return "~";
	return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}
