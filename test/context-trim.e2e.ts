// End-to-end check with a real Pi session: the trim extension's context edits must actually shrink what
// buildSessionContext sends to the model, and the session file must still keep the original entry.
// Run: SERENE_HOME=$(mktemp -d) node --experimental-strip-types test/context-trim.e2e.ts
import { SessionManager, buildSessionContext } from "@earendil-works/pi-coding-agent";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { contextTrimExtension, KEEP_TURNS } = await import("../src/context-trim.ts");

const dir = mkdtempSync(join(tmpdir(), "serene-trim-"));
const manager = SessionManager.create(process.cwd(), dir);

// Build a branch like a real one: a user message, a big read result, then enough turns to age it out.
const bigText = "x".repeat(8000);
manager.appendMessage({ role: "user", content: "看看这个文件", timestamp: Date.now() });
manager.appendMessage({
	role: "assistant",
	content: [{ type: "toolCall", id: "call1", name: "read", arguments: { path: "/tmp/big.txt" } }],
	isStopped: false,
	durationMs: 1,
	timestamp: Date.now(),
});
const resultId = manager.appendMessage({
	role: "toolResult",
	toolCallId: "call1",
	toolName: "read",
	content: [{ type: "text", text: bigText }],
	isError: false,
	timestamp: Date.now(),
});
for (let turn = 0; turn < KEEP_TURNS + 1; turn++) {
	manager.appendMessage({ role: "user", content: `第 ${turn} 轮`, timestamp: Date.now() });
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: `回 ${turn}` }],
		isStopped: false,
		durationMs: 1,
		timestamp: Date.now(),
	});
}

// Fire the extension handler as agent_before_settle would.
let handler: ((event: unknown, ctx: { sessionManager: { getBranch(): unknown } }) => unknown) | undefined;
contextTrimExtension()({ on: (name: string, h: typeof handler) => { if (name === "agent_before_settle") handler = h; } } as never);
const out = handler?.({ type: "agent_before_settle", entries: [] }, { sessionManager: { getBranch: () => manager.getBranch() } }) as
	| { entries: { type: "context_edit"; targetId: string; replacement: { content: unknown } | null }[] }
	| undefined;

const targets = out?.entries.map((edit) => edit.targetId) ?? [];
console.log("edit targets:", JSON.stringify(targets));
if (!targets.includes(resultId)) {
	console.error("FAIL: the big tool result was not selected for trimming");
	process.exit(1);
}

// Apply the edit the way agent-session.js does at the boundary, then measure the projected context.
for (const edit of out!.entries) manager.appendContextEdit(edit.targetId, edit.replacement);
const before = bigText.length;
const context = buildSessionContext(manager.getEntries(), manager.getLeafId());
const modelText = context.messages.map((message) => JSON.stringify(message.content ?? "")).join("");
const stillThere = modelText.includes(bigText.slice(0, 1000));
const placeholderThere = modelText.includes("太久远了");
console.log(`model context chars: ${modelText.length}, original ${before}-char result still present: ${stillThere}, placeholder present: ${placeholderThere}`);

// The session file keeps the original entry (the page rebuilds from it).
const keptEntry = manager.getEntry(resultId);
const fileKeeps = JSON.stringify(keptEntry ?? {}).includes("xxxx");
console.log(`session file still holds the original: ${fileKeeps}`);

const ok = !stillThere && placeholderThere && fileKeeps;
console.log(ok ? "PASS e2e: context edit removes the big result from model context, file keeps it" : "FAIL e2e");
process.exit(ok ? 0 : 1);
