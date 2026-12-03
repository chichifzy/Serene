// The approval gate: an inline extension that holds risky tool calls until the user answers in the page.
import { type ExtensionFactory, isToolCallEventType, type ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { type FileChange, plannedChange } from "./changes.ts";
import type { TrustLevel } from "./config.ts";
import { ASK_TOOL } from "./ask.ts";
import { BASH_TOOLS } from "./bash.ts";
import { OFFER_TOOL } from "./mcp.ts";
import { DELEGATION_TOOLS } from "./agents.ts";
import { MEMORY_TOOLS } from "./memory-extension.ts";
import { REMINDER_TOOLS } from "./reminders.ts";
import { SKILL_TOOLS } from "./skill-tools.ts";
import { commandRisk, readRisk, writeRisk } from "./risk.ts";

/** One pending question shown above the input box; writes and edits carry the diff instead of a detail text. */
export interface ApprovalRequest {
	id: string;
	title: string;
	detail: string;
	change?: FileChange;
	/** Set when risk.ts flagged the call; it asks at every trust level. */
	risk?: string;
	/** Set when one of 如心's agents asks, so the page can say which task it is for. */
	from?: { task: string; agent: string };
}

export interface ApprovalEvents {
	requested(request: ApprovalRequest): void;
	settled(id: string): void;
}

/**
 * Tools that route to other tools (their nested calls pass through this gate again), touch only 如心's own memory,
 * or only show buttons to the user (add a tool, answer a question).
 */
const FREE_TOOLS = new Set<string>([
	"codemode",
	"tool_search",
	OFFER_TOOL,
	ASK_TOOL,
	...MEMORY_TOOLS,
	...DELEGATION_TOOLS,
	// Checking on or extending a command that already runs; extend asks for consent itself, in its own turn.
	// Reminders only write 如心's own list, and firing one is what the user asked for in the first place.
	...BASH_TOOLS,
	...REMINDER_TOOLS,
	// Writing, changing and equipping only touch her own skills and agents; deleting one cannot be undone, so it asks.
	...SKILL_TOOLS.filter((tool) => tool !== "delete_skill"),
]);
const READ_TOOLS = new Set<string>(["read", "grep", "find", "ls"]);
const WRITE_TOOLS = new Set<string>(["write", "edit"]);
const DETAIL_LIMIT = 1200;

/** Pending approvals and the extension that creates them. */
export class ApprovalGate {
	private readonly pending = new Map<string, (approved: boolean) => void>();
	private readonly openRequests = new Map<string, ApprovalRequest>();
	private readonly events: ApprovalEvents;
	private readonly trust: () => TrustLevel;
	private nextId = 1;

	/** `trust` is read on every call, so a change in settings applies to the very next action. */
	constructor(events: ApprovalEvents, trust: () => TrustLevel) {
		this.events = events;
		this.trust = trust;
	}

	/**
	 * The extension to load into every session. `actor` names who asks in the title ("如心想…", "Search Agent 想…");
	 * an agent's requests carry `from`.
	 */
	extension(actor = "如心", from?: { task: string; agent: string }): ExtensionFactory {
		return (pi) => {
			pi.on("tool_call", async (event, ctx) => {
				if (FREE_TOOLS.has(event.toolName)) return undefined;
				const risk = riskOf(event, ctx.cwd);
				if (risk === undefined && !asksAt(event.toolName, this.trust())) return undefined;
				const approved = await this.ask({ ...(await describe(event, ctx.cwd, actor)), risk, from }, ctx.signal);
				if (approved) return undefined;
				return { block: true, reason: "用户点了拒绝，这次操作没有执行。" };
			});
		};
	}

	/** Answers a pending request; false when the id is unknown or already answered. */
	answer(id: string, approved: boolean): boolean {
		const resolve = this.pending.get(id);
		if (!resolve) return false;
		resolve(approved);
		return true;
	}

	/** Open requests, so a reloaded page can show them again. */
	open(): ApprovalRequest[] {
		return [...this.openRequests.values()];
	}

	/** Rejects what 如心's main session still has open, used when it is replaced; agents' requests stay. */
	rejectAll(): void {
		for (const [id, resolve] of [...this.pending]) if (!this.openRequests.get(id)?.from) resolve(false);
	}

	private ask(content: Omit<ApprovalRequest, "id">, signal: AbortSignal | undefined): Promise<boolean> {
		const request: ApprovalRequest = { id: String(this.nextId++), ...content };
		return new Promise((resolve) => {
			const finish = (approved: boolean) => {
				this.pending.delete(request.id);
				this.openRequests.delete(request.id);
				signal?.removeEventListener("abort", onAbort);
				this.events.settled(request.id);
				resolve(approved);
			};
			const onAbort = () => finish(false);
			if (signal?.aborted) {
				resolve(false);
				return;
			}
			signal?.addEventListener("abort", onAbort, { once: true });
			this.pending.set(request.id, finish);
			this.openRequests.set(request.id, request);
			this.events.requested(request);
		});
	}
}

/** Whether a tool without a risk flag asks at this trust level. */
function asksAt(toolName: string, trust: TrustLevel): boolean {
	if (READ_TOOLS.has(toolName)) return trust === 0;
	if (WRITE_TOOLS.has(toolName)) return trust <= 1;
	// Commands, and every other tool (MCP servers can do anything a command can).
	return trust <= 2;
}

function riskOf(event: ToolCallEvent, cwd: string): string | undefined {
	if (isToolCallEventType("bash", event)) return commandRisk(event.input.command, cwd);
	if (isToolCallEventType("write", event) || isToolCallEventType("edit", event)) return writeRisk(event.input.path, cwd);
	if (isToolCallEventType("read", event)) return readRisk(event.input.path, cwd);
	if (isToolCallEventType("grep", event) || isToolCallEventType("find", event) || isToolCallEventType("ls", event)) {
		return event.input.path === undefined ? undefined : readRisk(event.input.path, cwd);
	}
	return undefined;
}

async function describe(event: ToolCallEvent, cwd: string, actor: string): Promise<Omit<ApprovalRequest, "id">> {
	// "如心想…" reads as one word; a Latin name needs a space before 想.
	const who = /[A-Za-z0-9]$/.test(actor) ? `${actor} ` : actor;
	if (isToolCallEventType("bash", event)) {
		return { title: `${who}想在你电脑上执行命令`, detail: event.input.command };
	}
	if (isToolCallEventType("read", event)) return { title: `${who}想看一个文件`, detail: event.input.path };
	if (isToolCallEventType("ls", event)) return { title: `${who}想看看一个文件夹`, detail: event.input.path ?? "主目录" };
	if (isToolCallEventType("grep", event) || isToolCallEventType("find", event)) {
		return { title: `${who}想搜一下你的文件`, detail: `${event.input.pattern}\n在 ${event.input.path ?? "主目录"}` };
	}
	if (event.toolName === "delete_skill") {
		const name = (event.input as { name?: unknown }).name;
		return { title: `${who}想删掉自己写的技能`, detail: `${typeof name === "string" ? name : ""}\n删了就收不回，配着它的代理也用不到了` };
	}
	const change = await plannedChange(event, cwd);
	if (change) {
		return { title: change.created ? `${who}想新建文件` : `${who}想修改文件`, detail: change.path, change };
	}
	const mcp = /^mcp__(.+?)__(.+)$/.exec(event.toolName);
	const title = mcp ? `${who}想用 ${mcp[1]} 的 ${mcp[2]}` : `${who}想使用 ${event.toolName}`;
	return { title, detail: clip(JSON.stringify(event.input, null, 2)) };
}

function clip(text: string): string {
	return text.length > DETAIL_LIMIT ? `${text.slice(0, DETAIL_LIMIT)}\n…（后面还有 ${text.length - DETAIL_LIMIT} 个字符）` : text;
}
