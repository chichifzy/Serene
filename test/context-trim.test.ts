// Direct test of the context-trim extension: builds fake branches and checks which entries get placeholders.
// Run: SERENE_HOME=$(mktemp -d) node --experimental-strip-types test/context-trim.test.ts
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Minimal stand-ins for the SDK types the extension reads.
type FakeEntry =
	| { type: "message"; id: string; message: { role: string; toolName?: string; content: { type: string; text?: string }[]; isError?: boolean } }
	| { type: "compaction"; id: string; firstKeptEntryId: string | null };

function entry(id: string, role: string, extra: Partial<Extract<FakeEntry, { type: "message" }>["message"]> = {}): FakeEntry {
	return { type: "message", id, message: { role, content: [], ...extra } };
}

const { contextTrimExtension } = await import("../src/context-trim.ts");

// The extension only touches pi.on; capture the handler.
let handler: ((event: unknown, ctx: { sessionManager: { getBranch(): FakeEntry[] } }) => unknown) | undefined;
const fakePi = { on: (name: string, h: typeof handler) => { if (name === "agent_before_settle") handler = h; } };
contextTrimExtension()(fakePi as never);

const big = (chars: number) => [{ type: "text", text: "x".repeat(chars) }];
const mk = (dir: string) => ({ sessionManager: { getBranch: () => branchOf(dir) } });

function run(dir: string) {
	// A boundary event always carries the drafts collected so far; here that starts empty.
	return handler?.({ type: "agent_before_settle", entries: [] }, mk(dir)) as { entries: { type: "context_edit"; targetId: string }[] } | undefined;
}

function branchOf(dir: string): FakeEntry[] {
	if (dir === "fresh") {
		// Everything from the current turn: nothing to trim.
		return [entry("u1", "user"), entry("a1", "assistant"), entry("r1", "toolResult", { toolName: "read", content: big(8000) }), entry("a2", "assistant")];
	}
	if (dir === "old-big") {
		// A read result 4 user turns back, over the threshold: gets a placeholder.
		return [
			entry("u1", "user"),
			entry("r1", "toolResult", { toolName: "read", content: big(9000) }),
			entry("a1", "assistant"),
			entry("u2", "user"),
			entry("r2", "toolResult", { toolName: "read", content: big(6000) }),
			entry("a2", "assistant"),
			entry("u3", "user"),
			entry("a3", "assistant"),
			entry("u4", "user"),
			entry("a4", "assistant"),
			entry("u5", "user"),
			entry("a5", "assistant"),
		];
	}
	if (dir === "recent-big") {
		// Big, but only 2 turns back: kept.
		return [
			entry("r1", "toolResult", { toolName: "read", content: big(9000) }),
			entry("u1", "user"),
			entry("r2", "toolResult", { toolName: "read", content: big(6000) }),
			entry("u2", "user"),
			entry("r3", "toolResult", { toolName: "read", content: big(7000) }),
			entry("a1", "assistant"),
		];
	}
	if (dir === "kinds") {
		// Small result, error, bash and MCP-image results stay; old big ones go.
		return [
			entry("r1", "toolResult", { toolName: "read", content: big(200) }),
			entry("u1", "user"),
			entry("r2", "toolResult", { toolName: "read", content: big(9000), isError: true }),
			entry("r3", "toolResult", { toolName: "bash", content: big(9000) }),
			entry("r4", "toolResult", { toolName: "ls", content: big(9000) }),
			entry("a1", "assistant"),
			entry("u2", "user"),
			entry("u3", "user"),
			entry("u4", "user"),
		];
	}
	if (dir === "compacted") {
		// Entries before the compaction's firstKeptEntryId are hidden already; only the kept span is scanned.
		return [
			entry("r0", "toolResult", { toolName: "read", content: big(9000) }),
			entry("u1", "user"),
			{ type: "compaction", id: "c1", firstKeptEntryId: "r1" },
			entry("r1", "toolResult", { toolName: "read", content: big(9000) }),
			entry("u2", "user"),
			entry("u3", "user"),
			entry("u4", "user"),
			entry("u5", "user"),
		];
	}
	return [];
}

const cases: [string, string[]][] = [
	["fresh", []],
	// r1 is 4 user turns from the end, r2 is 3: both outside KEEP_TURNS=3.
	["old-big", ["r1", "r2"]],
	["recent-big", []],
	["kinds", ["r4"]],
	["compacted", ["r1"]],
];
let failed = 0;
for (const [name, expected] of cases) {
	const got = (run(name)?.entries ?? []).map((edit) => edit.targetId).sort().join(",");
	const want = expected.sort().join(",");
	const ok = got === want;
	if (!ok) failed++;
	console.log(`${ok ? "ok" : "FAIL"}  ${name}: got [${got}] want [${want}]`);
}

// mcpTrimExtension: handler level.
const { mcpTrimExtension, MCP_TEXT_LIMIT } = await import("../src/context-trim.ts");
let toolResultHandler: ((event: { toolName: string; content: { type: string; text?: string }[] }) => unknown) | undefined;
const fakePi2 = { on: (name: string, h: typeof toolResultHandler) => { if (name === "tool_result") toolResultHandler = h; } };
mcpTrimExtension()(fakePi2 as never);
const long = "a".repeat(MCP_TEXT_LIMIT + 5000);
const mcpOut = toolResultHandler?.({
	toolName: "mcp__Cooper__listRecent",
	content: [{ type: "text", text: long }],
}) as { content: { type: string; text: string }[] } | undefined;
const trimmedText = mcpOut?.content[0]?.text ?? "";
const kept = trimmedText.replace(/[^a…（[\u4e00-\u9fff（） \d]/g, "").length;
console.log(
	trimmedText.length <= MCP_TEXT_LIMIT + 200 && trimmedText.includes("中间")
		? "ok   mcp trim: within limit, marker present"
		: `FAIL  mcp trim: len ${trimmedText.length}, has marker ${trimmedText.includes("中间")}`,
);
if (trimmedText.length > MCP_TEXT_LIMIT + 200 || !trimmedText.includes("中间")) failed++;

// A short MCP result and a non-MCP result pass through untouched.
const untouched1 = toolResultHandler?.({ toolName: "mcp__x__y", content: [{ type: "text", text: "short" }] });
const untouched2 = toolResultHandler?.({ toolName: "read", content: [{ type: "text", text: long }] });
const passOk = untouched1 === undefined && untouched2 === undefined;
console.log(passOk ? "ok   passthrough: short MCP and non-MCP untouched" : `FAIL  passthrough: ${JSON.stringify(untouched1?.constructor)}, ${JSON.stringify(untouched2?.constructor)}`);
if (!passOk) failed++;

// The ddp regression: a malformed text block with no `text` field must not crash (it once raised
// "Cannot read properties of undefined (reading 'length')" and killed the whole model request).
const malformed = toolResultHandler?.({
	toolName: "mcp__ddp__searchRequirements",
	content: [{ type: "text" }, { type: "text", text: "MCP tool ddp/searchRequirements returned an error" }],
}) as { content: { type: string; text?: string }[] } | undefined;
const malformedOk =
	Array.isArray(malformed?.content) &&
	malformed!.content.every((part) => typeof part.text === "string") &&
	malformed!.content.length > 0;
console.log(malformedOk ? "ok   malformed block: dropped, no crash, text kept" : `FAIL  malformed block: ${JSON.stringify(malformed)}`);
if (!malformedOk) failed++;

// A result made only of the malformed block becomes one readable line.
const emptyResult = toolResultHandler?.({ toolName: "mcp__ddp__searchRequirements", content: [{ type: "text" }] }) as
	| { content: { type: string; text?: string }[] }
	| undefined;
const emptyOk = Array.isArray(emptyResult?.content) && typeof emptyResult?.content[0]?.text === "string" && emptyResult!.content.length === 1;
console.log(emptyOk ? "ok   empty after drop: one readable line" : `FAIL  empty after drop: ${JSON.stringify(emptyResult)}`);
if (!emptyOk) failed++;

process.exit(failed === 0 ? 0 : 1);
