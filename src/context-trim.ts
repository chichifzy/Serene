// Keeping 如心's context lean: big tool results are replaced by one-line placeholders once they are old, and MCP
// results over the limit are trimmed at the tail (the full text stays in the pi-mcp temp file it points to).
// The placeholders reuse Pi's context edits — the same append-only mechanism that took the old serene-focus
// messages out of her context — so the session file keeps every original for the page; only the model sees less.
import type { ExtensionFactory, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import type { TextContent } from "@earendil-works/pi-ai";

/** Tool results over this many characters are replaced by a placeholder once old. */
export const TRIM_THRESHOLD = 5_000;
/** A run's big results stay whole for this many later turns, so what she is working on stays in reach. */
export const KEEP_TURNS = 3;
/** Text of an MCP result over this many characters keeps its start and end and loses the middle. */
export const MCP_TEXT_LIMIT = 12_000;

/** Tool results worth keeping whole: bash keeps its card in the chat, and images are not text to trim. */
const WHOLE_RESULTS = new Set(["bash", "bash_status", "extend_bash"]);

/** How many user turns precede an entry, counting from the end of the branch; the current turn counts as 0. */
function turnsFromEnd(branch: { type: string; message?: unknown }[], index: number): number {
	let turns = 0;
	for (let i = branch.length - 1; i > index; i--) {
		const entry = branch[i];
		if (entry.type === "message" && (entry.message as { role?: string } | undefined)?.role === "user") turns++;
	}
	return turns;
}

/** The placeholder content for one tool result: what it was, how big, and that re-reading brings it back. */
function placeholder(toolName: string, chars: number): TextContent[] {
	return [
		{
			type: "text",
			text: `（这条 ${toolName} 的结果有 ${chars} 字，太久远了，先收起来省地方。需要的话重新调用一次就能拿回来。）`,
		},
	];
}

/**
 * Replaces old oversized tool results with placeholders. Fires at the agent_before_settle boundary, where Pi
 * accepts context-edit drafts; entries older than KEEP_TURNS user turns and before the last compaction are
 * summarized away anyway, so only the live span between them is scanned.
 */
export function contextTrimExtension(): ExtensionFactory {
	return (pi) => {
		pi.on("agent_before_settle", (event, ctx) => {
			const branch = ctx.sessionManager.getBranch();
			const edits: { type: "context_edit"; targetId: string; replacement: { content: TextContent[] } | null }[] = [];
			const edited = new Set(branch.flatMap((entry) => (entry.type === "context_edit" ? [entry.targetId] : [])));
			// The latest compaction already hid everything before its firstKeptEntryId; trimming starts there.
			let keptFrom = 0;
			for (let i = branch.length - 1; i >= 0; i--) {
				const entry = branch[i];
				if (entry.type === "compaction") {
					keptFrom = Math.max(
						0,
						branch.findIndex((candidate) => candidate.id === entry.firstKeptEntryId),
					);
					break;
				}
			}
			for (let i = keptFrom; i < branch.length; i++) {
				const entry = branch[i];
				if (entry.type !== "message" || entry.message.role !== "toolResult" || edited.has(entry.id)) continue;
				if (turnsFromEnd(branch, i) < KEEP_TURNS) continue;
				const message = entry.message;
				if (message.isError || WHOLE_RESULTS.has(message.toolName)) continue;
				// Images are counted with the text: a huge base64 blob is exactly what needs the placeholder.
				// A malformed block without `text` (seen from ddp) counts as nothing rather than crashing.
				const chars = message.content.reduce(
					(sum, part) => sum + (part.type === "text" ? (typeof part.text === "string" ? part.text.length : 0) : 65_536),
					0,
				);
				if (chars < TRIM_THRESHOLD) continue;
				edits.push({
					type: "context_edit",
					targetId: entry.id,
					replacement: { content: placeholder(message.toolName, chars) },
				});
			}
			// Merge with drafts other handlers already returned, not replace them.
			return edits.length ? { entries: [...event.entries, ...edits] } : undefined;
		});
	};
}

/** Whether a tool result came from one of her MCP servers, as mcp.ts names them: mcp__服务名__工具名. */
function isMcpResult(toolName: string): boolean {
	return /^mcp__/.test(toolName);
}

/**
 * Trims MCP tool results to MCP_TEXT_LIMIT characters. pi-mcp itself cuts at 20KB in the middle and saves the
 * full text to a temp file; this is a second, tighter cut for a chat companion, keeping the start and end and
 * the "[Full output: …]" pointer, so she can still go read the whole thing.
 *
 * A server may return a malformed text block with no `text` field (ddp does); pi-mcp passes it through as
 * `{"type":"text"}`, so every read here treats `text` as optional — such blocks are dropped, and a result left
 * with no text at all becomes one line saying so.
 */
export function mcpTrimExtension(): ExtensionFactory {
	return (pi) => {
		pi.on("tool_result", (event: ToolResultEvent) => {
			if (!isMcpResult(event.toolName)) return undefined;
			let changed = false;
			const content = event.content.flatMap((part): (TextContent | typeof part)[] => {
				if (part.type !== "text") return [part];
				const text = typeof part.text === "string" ? part.text : "";
				// A malformed block with no `text` field is dropped, not passed on.
				if (!text) {
					changed = true;
					return [];
				}
				if (text.length <= MCP_TEXT_LIMIT) return [part];
				changed = true;
				const head = [...text.slice(0, Math.floor(MCP_TEXT_LIMIT * 0.7))];
				const tail = [...text.slice(-Math.floor(MCP_TEXT_LIMIT * 0.3))];
				const removed = text.length - head.length - tail.length;
				return [{ type: "text" as const, text: `${head.join("")}\n…（中间 ${removed} 字略去，完整内容见上方指路或重新调用）…\n${tail.join("")}` }];
			});
			if (content.length === 0) return { content: [{ type: "text", text: "（工具没返回可读的内容）" }] };
			return changed ? { content } : undefined;
		});
	};
}
