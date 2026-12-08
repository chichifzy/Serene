// Taking the conversation back to before one of the user's messages: that message and everything after it leave the
// session file for good. The file as it was is copied to DATA_DIR/backups/<time>-rewind/ first.
import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DATA_DIR } from "./config.ts";

const BACKUPS_DIR = join(DATA_DIR, "backups");

/**
 * Removes entry `id` and every entry that descends from it from the session file at `file`. Lines that do not parse
 * (or are not entries, like the header) stay as they are. Returns how many entries went.
 */
export function cutFrom(file: string, id: string): number {
	const raw = readFileSync(file, "utf8");
	const lines = raw.split("\n");
	const parsed = lines.map((line) => {
		if (!line.trim()) return undefined;
		try {
			const entry = JSON.parse(line) as { type?: unknown; id?: unknown; parentId?: unknown };
			return typeof entry.id === "string" && entry.type !== "session"
				? { id: entry.id, parentId: typeof entry.parentId === "string" ? entry.parentId : null }
				: undefined;
		} catch {
			return undefined;
		}
	});
	// A child always comes after its parent in the file, so one pass finds the whole subtree.
	const gone = new Set<string>([id]);
	for (const entry of parsed) {
		if (entry && entry.parentId !== null && gone.has(entry.parentId)) gone.add(entry.id);
	}
	if (!parsed.some((entry) => entry?.id === id)) throw new Error("会话文件里找不到这条消息");

	const dir = join(BACKUPS_DIR, `${stamp()}-rewind`);
	mkdirSync(dir, { recursive: true });
	copyFileSync(file, join(dir, basename(file)));

	const kept = lines.filter((line, i) => {
		const entry = parsed[i];
		if (entry) return !gone.has(entry.id);
		return line.trim() !== "";
	});
	const temp = `${file}.rewind-tmp`;
	writeFileSync(temp, kept.map((line) => `${line}\n`).join(""));
	renameSync(temp, file);
	return gone.size;
}

function stamp(): string {
	const now = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}
