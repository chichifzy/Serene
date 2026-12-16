// A Pi session file as the page shows it: the lines of the main chat, or of a chat between 如心 and one of her agents.
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { type Action, actionOf } from "./actions.ts";
import { REPORT_NOTE, TASK_RESULT, type TaskNote } from "./agents.ts";
import { ASK_TOOL, askOf } from "./ask.ts";
import { CHANGES_ENTRY, type FileChange } from "./changes.ts";
import { type ShownFocus, splitAttachments } from "./focus.ts";
import type { BashRun } from "./bash.ts";

import type { ApprovalNotice } from "./approval.ts";
const AI_APPROVAL_ENTRY = "serene-ai-approval";

/** The custom message a clone's handover goes into the main conversation as; its details are a Handover. */
export const CLONE_MERGE = "serene-clone-merge";

/** What a clone hands back when it is merged: three parts for the main conversation, one for the diary. */
export interface Handover {
	clone: string;
	conclusions: string;
	done: string;
	open: string;
	remember: string;
}

/** One line of chat history as the page shows it: a message, a 修改记录 card, an action note or a task result. */
export type ChatLine =
	/** `id` is the session entry of the message; the page names it to take the conversation back to before it. */
	| { role: "user"; text: string; attachments?: ShownFocus[]; at?: number; id?: string }
	/** `id` is the session entry of the reply; the page names it to split a clone off right after it. */
	| { role: "serene"; text: string; at?: number; id?: string }
	| { role: "merge"; handover: Handover; at?: number }
	| ({ role: "approval_notice" } & ApprovalNotice)
	| { role: "changes"; files: FileChange[] }
	| { role: "action"; action: Action }
	| { role: "task"; task: TaskNote }
	| { role: "bash"; run: BashRun };

/** An assistant message with the time its line first showed on the page; stored in the session file with it. */
export type Shown = { sereneShownAt?: number };

/**
 * Every line of the branch, including those compaction has summarized away: compaction only shortens what the model
 * sees, the session file keeps every entry. The file is in the order the model saw things, and a message sent while
 * the model was busy only joins after its current reply, so lines are sorted by when the page showed them instead.
 */
export function linesOf(branch: SessionEntry[], cwd: string): ChatLine[] {
	const lines: { line: ChatLine; at: number }[] = [];
	// Tool calls by id, so a result that went through can be told as what was done.
	const calls = new Map<string, { name: string; args: unknown }>();
	for (const entry of branch) {
		if (entry.type === "custom" && entry.customType === AI_APPROVAL_ENTRY) {
			const data = entry.data as ApprovalNotice;
			lines.push({ line: { role: "approval_notice", ...data }, at: Date.parse(entry.timestamp) });
			continue;
		}
		if (entry.type === "custom" && entry.customType === CHANGES_ENTRY) {
			// Written by changesExtension as { files }; the session file is ours.
			const files = (entry.data as { files: FileChange[] }).files;
			lines.push({ line: { role: "changes", files }, at: Date.parse(entry.timestamp) });
			continue;
		}
		if (entry.type === "custom_message" && entry.customType === CLONE_MERGE) {
			// Written by the server's merge with the handover in details.
			const handover = entry.details as Handover | undefined;
			if (handover) lines.push({ line: { role: "merge", handover }, at: Date.parse(entry.timestamp) });
			continue;
		}
		if (entry.type === "custom_message" && entry.customType === TASK_RESULT) {
			// Written by delegation.ts with the tasks it reports in details.
			const tasks = (entry.details as { tasks?: TaskNote[] } | undefined)?.tasks ?? [];
			for (const task of tasks) lines.push({ line: { role: "task", task }, at: Date.parse(entry.timestamp) });
			continue;
		}
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "user") {
			const raw = typeof message.content === "string" ? message.content : joinText(message.content);
			const { text, attachments } = splitAttachments(raw.replace(REPORT_NOTE, ""));
			const line: ChatLine = attachments.length ? { role: "user", text, attachments, id: entry.id } : { role: "user", text, id: entry.id };
			// Set when the message was sent or queued, which is when the page showed it.
			if (text || attachments.length) lines.push({ line, at: message.timestamp });
		} else if (message.role === "assistant") {
			const text = joinText(message.content);
			// Replies saved before sereneShownAt existed fall back to when they finished.
			const at = (message as Shown).sereneShownAt ?? message.timestamp + (message.durationMs ?? 0);
			if (text) lines.push({ line: { role: "serene", text, id: entry.id }, at });
			for (const part of message.content) {
				if (part.type === "toolCall") calls.set(part.id, { name: part.name, args: part.arguments });
			}
		} else if (message.role === "toolResult") {
			const call = calls.get(message.toolCallId);
			// A question she asked with ask_user is a message of hers on the page.
			const question = call?.name === ASK_TOOL && !message.isError ? askOf(call.args)?.question : undefined;
			if (question) lines.push({ line: { role: "serene", text: question }, at: message.timestamp });
			// A bash call keeps its own card, with the command, the output and how long it ran.
			if (call?.name === "bash") {
				const card = bashCard(message.details, call, message.timestamp, message.isError);
				if (card) lines.push({ line: { role: "bash", run: card }, at: message.timestamp });
				continue;
			}
			const action = call && !message.isError ? actionOf(call.name, call.args, cwd) : undefined;
			if (action) lines.push({ line: { role: "action", action }, at: message.timestamp });
		}
	}
	// A line without a usable time stays right after the line before it; the sort is stable, so ties keep file order.
	let last = 0;
	for (const item of lines) {
		if (Number.isFinite(item.at) && item.at > 0) last = item.at;
		else item.at = last;
	}
	// A message keeps its time, which the page shows when the pointer rests on its bubble.
	return lines
		.sort((a, b) => a.at - b.at)
		.map(({ line, at }) => (line.role === "user" || line.role === "serene" || line.role === "merge") && at > 0 ? { ...line, at } : line);
}

export function joinText(content: ReadonlyArray<{ type: string; text?: string }>): string {
	return content
		.filter((part) => part.type === "text")
		.map((part) => part.text ?? "")
		.join("")
		.trim();
}

/** The card of one bash call from the session file: the tool's details when it left them, else what is known. */
function bashCard(
	details: unknown,
	call: { name: string; args: unknown },
	endedAt: number,
	isError: boolean,
): BashRun | undefined {
	const args = typeof call.args === "object" && call.args !== null ? (call.args as Record<string, unknown>) : {};
	const command = typeof args.command === "string" ? args.command : "";
	if (!command) return undefined;
	const card = details as { card?: Partial<BashRun> } | undefined;
	const base = card?.card ?? {};
	return {
		id: typeof base.id === "string" ? base.id : "",
		command,
		output: typeof base.output === "string" ? base.output : "",
		startedAt: typeof base.startedAt === "number" ? base.startedAt : endedAt,
		endedAt: typeof base.endedAt === "number" ? base.endedAt : endedAt,
		end: isError ? "done" : base.end,
		exitCode: typeof base.exitCode === "number" ? base.exitCode : isError ? 1 : base.exitCode,
	};
}
