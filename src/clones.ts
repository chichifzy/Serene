// 如心's clones (分身): side conversations next to the main one. Their session files live in SESSIONS_DIR/clones,
// one level down, so Pi's continueRecent() on SESSIONS_DIR never mistakes one for the main conversation. What the
// list shows about them (name, number, whether they are still open) is kept in clones.json in the same folder.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DATA_DIR, SESSIONS_DIR } from "./config.ts";

export const CLONES_DIR = join(SESSIONS_DIR, "clones");
export const CLONES_FILE = join(CLONES_DIR, "clones.json");
/** The id the main conversation goes by wherever a conversation is named. */
export const MAIN = "main";

/** open: can be talked to. merged / dropped: kept for reading only, grey in the list. */
export type CloneStatus = "open" | "merged" | "dropped";

export interface CloneRecord {
	id: string;
	number: number;
	name: string;
	/** Session file; it only exists once the first message is in it. */
	file: string;
	status: CloneStatus;
	createdAt: number;
	updatedAt: number;
	endedAt?: number;
	/** The conversation and entry it was split off from; absent for a blank one. */
	from?: { conv: string; entry: string };
}

/** A clone as the page shows it. */
export interface CloneView {
	id: string;
	number: number;
	name: string;
	status: CloneStatus;
	createdAt: number;
	updatedAt: number;
	endedAt?: number;
	forked: boolean;
}

interface ClonesFile {
	next: number;
	clones: CloneRecord[];
}

function read(): ClonesFile {
	return readClonesFile(CLONES_FILE);
}

/**
 * A clones.json as it is on disk, here or in a backup. Every clone's file is in CLONES_DIR; only its name is trusted,
 * so a list from a backup made under another home folder (or edited by hand) still points here and nowhere else.
 */
export function readClonesFile(path: string): ClonesFile {
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<ClonesFile>;
		const clones = Array.isArray(raw.clones)
			? raw.clones.filter(isRecord).map((item) => ({ ...item, file: join(CLONES_DIR, basename(item.file)) }))
			: [];
		const next = typeof raw.next === "number" && raw.next > 0 ? raw.next : clones.reduce((n, c) => Math.max(n, c.number + 1), 1);
		return { next, clones };
	} catch {
		return { next: 1, clones: [] };
	}
}

function isRecord(value: unknown): value is CloneRecord {
	const item = value as CloneRecord;
	return (
		!!item &&
		typeof item.id === "string" &&
		isCloneId(item.id) &&
		typeof item.file === "string" &&
		typeof item.number === "number" &&
		typeof item.name === "string" &&
		(item.status === "open" || item.status === "merged" || item.status === "dropped") &&
		typeof item.createdAt === "number" &&
		typeof item.updatedAt === "number"
	);
}

/**
 * Puts imported clones into the list: one with an id already here replaces it, the others are added. An imported
 * clone still named 分身 N whose N another clone here already reads gets the smallest free N instead, so no two
 * clones go by the same name.
 */
export function mergeClones(incoming: CloneRecord[]): CloneRecord[] {
	const data = read();
	const ids = new Set(incoming.map((item) => item.id));
	data.clones = data.clones.filter((item) => !ids.has(item.id));
	const taken = new Set(data.clones.flatMap((item) => numberIn(item.name)));
	const merged: CloneRecord[] = [];
	for (const item of incoming) {
		const record = { ...item };
		const [n] = numberIn(record.name);
		if (n !== undefined && taken.has(n)) {
			let free = 1;
			while (taken.has(free)) free++;
			record.number = free;
			record.name = `分身 ${free}`;
		}
		for (const k of numberIn(record.name)) taken.add(k);
		data.clones.push(record);
		merged.push(record);
		data.next = Math.max(data.next, record.number + 1);
	}
	write(data);
	return merged;
}

function numberIn(name: string): number[] {
	const m = name.match(/^分身 (\d+)$/);
	return m ? [Number(m[1])] : [];
}

function write(file: ClonesFile): void {
	mkdirSync(CLONES_DIR, { recursive: true });
	const temp = `${CLONES_FILE}.tmp`;
	writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
	renameSync(temp, CLONES_FILE);
}

/** Whether a value from the page could name a clone; ids are 12 hex digits. */
export function isCloneId(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{12}$/.test(value);
}

/** Every clone, newest first. */
export function listClones(): CloneRecord[] {
	return read().clones.sort((a, b) => b.createdAt - a.createdAt);
}

export function cloneById(id: string): CloneRecord | undefined {
	return read().clones.find((item) => item.id === id);
}

export function viewOf(record: CloneRecord): CloneView {
	return {
		id: record.id,
		number: record.number,
		name: record.name,
		status: record.status,
		createdAt: record.createdAt,
		updatedAt: record.updatedAt,
		endedAt: record.endedAt,
		forked: record.from !== undefined,
	};
}

/** A fresh id and number for a clone about to be made, so its session file can be named before it is recorded. */
export function newCloneId(): string {
	return randomBytes(6).toString("hex");
}

/** Records a new open clone, named 分身 N. */
export function addClone(id: string, file: string, from?: { conv: string; entry: string }): CloneRecord {
	const data = read();
	const now = Date.now();
	// The smallest N no name in the list reads 分身 N with: a clone that took a topic as its name, or was deleted,
	// gives its number out again.
	const taken = new Set(data.clones.flatMap((item) => numberIn(item.name)));
	let number = 1;
	while (taken.has(number)) number++;
	const record: CloneRecord = { id, number, name: `分身 ${number}`, file, status: "open", createdAt: now, updatedAt: now, from };
	data.clones.push(record);
	data.next = Math.max(data.next, number + 1);
	write(data);
	return record;
}

/** Changes a clone's record; undefined when it is gone. */
export function updateClone(id: string, patch: Partial<Pick<CloneRecord, "name" | "status" | "updatedAt" | "endedAt">>): CloneRecord | undefined {
	const data = read();
	const record = data.clones.find((item) => item.id === id);
	if (!record) return undefined;
	Object.assign(record, patch);
	write(data);
	return record;
}

/** Forgets a clone and its files: its session, its draft and its folders in focus. */
export function removeClone(id: string): void {
	const data = read();
	const record = data.clones.find((item) => item.id === id);
	if (!record) return;
	data.clones = data.clones.filter((item) => item !== record);
	write(data);
	if (record.file.startsWith(CLONES_DIR) && existsSync(record.file)) rmSync(record.file, { force: true });
	rmSync(draftFileOf(id), { force: true });
	rmSync(focusFileOf(id), { force: true });
}

/** Where the input of a conversation is kept; the main one keeps the file it always had. */
export function draftFileOf(conv: string): string {
	return conv === MAIN ? join(DATA_DIR, "draft.json") : join(CLONES_DIR, `${conv}.draft.json`);
}

/** Where the folders in focus of a conversation are kept; the main one keeps the file it always had. */
export function focusFileOf(conv: string): string {
	return conv === MAIN ? join(DATA_DIR, "focus.json") : join(CLONES_DIR, `${conv}.focus.json`);
}
