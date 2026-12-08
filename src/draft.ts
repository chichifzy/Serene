// What the user was typing, with the files waiting to go along, kept in DATA_DIR/draft.json so it is still there
// after the app is closed and opened again. The page's own storage would not do: its address changes with every
// start (the macOS app runs the server on a free port), and with it the storage the page sees.
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./config.ts";
import { type FocusItem, focusItems, type ShownFocus, shown } from "./focus.ts";

const DRAFT_FILE = join(DATA_DIR, "draft.json");
const MAX_TEXT = 200_000;

export interface Draft {
	text: string;
	attachments: ShownFocus[];
}

/** The saved draft; attached files that are gone by now are left out. */
export function loadDraft(): Draft {
	try {
		const raw = JSON.parse(readFileSync(DRAFT_FILE, "utf8")) as { text?: unknown; attachments?: unknown };
		const text = typeof raw.text === "string" ? raw.text.slice(0, MAX_TEXT) : "";
		return { text, attachments: shown(focusItems(raw.attachments)) };
	} catch {
		return { text: "", attachments: [] };
	}
}

/** Saves the draft; an empty one removes the file. Trust boundary: `text` and `paths` come from the page. */
export function saveDraft(text: string, paths: unknown): void {
	const items: FocusItem[] = focusItems(paths);
	if (!text && items.length === 0) {
		rmSync(DRAFT_FILE, { force: true });
		return;
	}
	const temp = `${DRAFT_FILE}.tmp`;
	writeFileSync(temp, JSON.stringify({ text: text.slice(0, MAX_TEXT), attachments: items.map((item) => item.path) }));
	renameSync(temp, DRAFT_FILE);
}
