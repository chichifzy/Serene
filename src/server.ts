// Serene's local server: serves the chat page, relays chat events over SSE and, under `npm start`, opens a window.
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { ApprovalGate, type ApprovalRequest } from "./approval.ts";
import { resolveToolPath } from "./changes.ts";
import { type ChatEvent, type ChatLine, type Companion, openCompanion } from "./companion.ts";
import {
	clearConnection,
	type Connection,
	DATA_DIR,
	isTrustLevel,
	loadConnection,
	loadTrust,
	maskKey,
	saveConnection,
	saveTrust,
} from "./config.ts";
import { plausible, resolveWindow } from "./context-window.ts";
import { checkEndpoint, type Problem, probeModel, probeVision } from "./discovery.ts";
import { addFolders, chooseSaveTarget, chooseWithDialog, choosePaths, focusedFolders, focusItems, removeFolder, savePastedImage, shown } from "./focus.ts";
import { createSkill, installZip, listSkills, readSkill, removeSkill, updateSkill } from "./skills.ts";
import { bindable, checkBinding, listAgents, OPTIONAL_TOOLS, removeAgent, saveAgent } from "./agents.ts";
import { Delegation, type DelegationEvent } from "./delegation.ts";
import {
	addServers,
	parsePaste,
	probeAndRemember,
	removeServer,
	serverSummary,
	serverViews,
	setServerEnabled,
	setToolEnabled,
} from "./mcp.ts";
import { bashDeliversTo } from "./companion.ts";
import { discardStaged, exportTo, importStaged, isPart, localSummary, type Part, stage } from "./backup.ts";
import { killRunning } from "./bash.ts";
import { loadDraft, saveDraft } from "./draft.ts";
import { cutFrom } from "./rewind.ts";
import {
	addReminder,
	deleteReminder,
	listReminders,
	type Reminder,
	reminderById,
	startReminders,
	stopReminders,
	toggleReminder,
	updateReminder,
} from "./reminders.ts";

const HOST = "127.0.0.1";
const PORT = Number(process.env.SERENE_PORT ?? 7317);
const PAGE = readFileSync(join(import.meta.dirname, "..", "public", "index.html"), "utf8");
// Syntax highlighting for code blocks in replies, served locally so it works offline.
const HIGHLIGHT_JS = readFileSync(join(import.meta.dirname, "..", "node_modules", "@highlightjs", "cdn-assets", "highlight.min.js"), "utf8");
// 如心's avatar in the chat header.
const AVATAR_PNG = readFileSync(join(import.meta.dirname, "..", "public", "avatar.png"));
const MAX_BODY_BYTES = 1_000_000;
/** Set by the macOS app (mac/), which runs this server as its child process. */
const IN_SHELL = process.env.SERENE_SHELL === "1";
// Every API call carries this token, so other pages in the browser cannot drive 如心 or approve its actions.
const TOKEN = randomBytes(24).toString("hex");

type ServerEvent = ChatEvent | DelegationEvent | ({ type: "approval" } & ApprovalRequest) | { type: "approval_done"; id: string };

const clients = new Set<ServerResponse>();
let trust = loadTrust();
const gate = new ApprovalGate(
	{
		requested: (request) => broadcast({ type: "approval", ...request }),
		settled: (id) => broadcast({ type: "approval_done", id }),
	},
	() => trust,
);
let connection = loadConnection();
let companion: Companion | undefined;
// Results arriving while 如心's session is being replaced wait; mainReady() hands them over once she is back.
const delegation = new Delegation({
	gate,
	emit: broadcast,
	deliver: (text, tasks) => {
		if (!companion) return false;
		companion.deliver(text, tasks);
		return true;
	},
});
let startError: string | undefined;
// Background bash results reach whoever runs now, not the session the command started in.
bashDeliversTo(() => companion);

// Connections saved before vision was probed learn it once, before 如心 starts with them.
if (connection && connection.vision === undefined) {
	connection = await withVision(connection);
	if (connection.vision !== undefined) saveConnection(connection);
}
// models.json is derived from the connection; writing it on every start carries new fields (reasoning) into old setups.
if (connection) saveConnection(connection);
if (connection) await start(connection);
// An import picked but never finished, before a quit, leaves its unpacked zip behind.
discardStaged();

const server = createServer((req, res) => {
	handle(req, res).catch((error: unknown) => {
		console.error("[serene]", error);
		if (!res.headersSent) send(res, 500, { error: error instanceof Error ? error.message : String(error) });
	});
});
server.on("error", (error: NodeJS.ErrnoException) => {
	if (error.code === "EADDRINUSE") {
		console.error(`端口 ${PORT} 被占用了。可以用 SERENE_PORT=其他端口 npm start 换一个。`);
		process.exit(1);
	}
	throw error;
});
// SERENE_PORT=0 lets the system pick a free port; the Host check needs the real one.
let boundPort = PORT;
server.listen(PORT, HOST, () => {
	const address = server.address();
	if (address && typeof address === "object") boundPort = address.port;
	const url = `http://${HOST}:${boundPort}/?t=${TOKEN}`;
	console.log(`如心在这里：${url}`);
	// The macOS shell reads this line to find the page; see mac/Sources/ServerProcess.swift.
	if (IN_SHELL) console.log(`SERENE_READY ${url}`);
	if (!process.argv.includes("--no-open")) openWindow(url);
});
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, shutdown);
// The shell holds our stdin open; it closes when the app quits or crashes, so the server never outlives it.
if (IN_SHELL) {
	process.stdin.on("end", shutdown);
	process.stdin.resume();
}

/** A reminder's text as the approval for a missed one names it. */
function clipped(text: string): string {
	return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

function shutdown(): void {
	killRunning();
	stopReminders();
	delegation.dispose();
	companion?.dispose();
	process.exit(0);
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
	// DNS rebinding guard: only answer requests addressed to this machine's loopback name.
	const host = req.headers.host ?? "";
	if (host !== `${HOST}:${boundPort}` && host !== `localhost:${boundPort}`) return send(res, 403, { error: "forbidden" });

	const url = new URL(req.url ?? "/", `http://${host}`);
	if (req.method === "GET" && url.pathname === "/") {
		res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
		res.end(PAGE);
		return;
	}
	if (req.method === "GET" && url.pathname === "/vendor/highlight.min.js") {
		res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "max-age=86400" });
		res.end(HIGHLIGHT_JS);
		return;
	}
	if (req.method === "GET" && url.pathname === "/avatar.png") {
		res.writeHead(200, { "content-type": "image/png", "cache-control": "max-age=86400" });
		res.end(AVATAR_PNG);
		return;
	}
	if (!url.pathname.startsWith("/api/")) return send(res, 404, { error: "not found" });
	const token = url.pathname === "/api/events" ? url.searchParams.get("t") : req.headers["x-serene-token"];
	if (typeof token !== "string" || !sameToken(token)) return send(res, 401, { error: "unauthorized" });

	if (req.method === "GET" && url.pathname === "/api/events") return openEvents(res);
	if (req.method === "GET" && url.pathname === "/api/state") return send(res, 200, state());
	if (req.method === "GET" && url.pathname === "/api/history") {
		// Trust boundary: the page names where its oldest loaded line sits in the full history.
		const before = Number(url.searchParams.get("before"));
		if (!Number.isInteger(before) || before < 0) return send(res, 400, { error: "before 要是非负整数" });
		const task = url.searchParams.get("task");
		return send(res, 200, task ? taskPage(task, before) : historyPage(before));
	}
	if (req.method === "GET" && url.pathname === "/api/task") {
		const id = url.searchParams.get("id") ?? "";
		const page = taskPage(id);
		return send(res, 200, { ...delegation.state(id), history: page.lines, historyStart: page.start });
	}
	if (req.method !== "POST") return send(res, 405, { error: "method not allowed" });

	const body = await readJson(req);
	switch (url.pathname) {
		case "/api/check":
			return check(res, body);
		case "/api/setup":
			return setup(res, body);
		case "/api/reset":
			return reset(res);
		case "/api/say": {
			const text = stringField(body, "text").trim();
			const attachments = focusItems(body.attachments);
			if (!text && attachments.length === 0) return send(res, 400, { error: "说点什么吧" });
			if (!companion) return send(res, 409, { error: startError ?? "还没连上模型" });
			companion.say(text, attachments);
			return send(res, 200, { ok: true });
		}
		case "/api/focus": {
			// Folders stay in focus; anything else picked here is not a folder and is ignored.
			const items = focusItems(body.paths);
			if (items.length === 0) return send(res, 400, { error: "选的文件夹找不到了" });
			return send(res, 200, { folders: shown(addFolders(items)) });
		}
		case "/api/unfocus":
			return send(res, 200, { folders: shown(removeFolder(stringField(body, "path"))) });
		case "/api/paste": {
			// A screenshot pasted into the composer: stored under ~/.serene/pasted, then it is just an attachment.
			const item = safeSkill(() => savePastedImage(body.image));
			if ("error" in item) return send(res, 400, item);
			return send(res, 200, { item: shown([item])[0] });
		}
		case "/api/inspect":
			// Files picked as attachments: which still exist, with how the chat shows them.
			return send(res, 200, { items: shown(focusItems(body.paths)) });
		case "/api/choose": {
			// In a browser the page cannot learn real paths, so the server opens the macOS dialog; the app has its own.
			if (body.kind !== "folder" && body.kind !== "file") return send(res, 400, { error: "只能选文件夹或文件" });
			return send(res, 200, { paths: await chooseWithDialog(body.kind) });
		}
		case "/api/trust": {
			// Trust boundary: request body from the page.
			if (!isTrustLevel(body.level)) return send(res, 400, { error: "信任度只能是 0 到 3" });
			trust = body.level;
			saveTrust(trust);
			return send(res, 200, { trust });
		}
		case "/api/approve": {
			const answered = gate.answer(stringField(body, "id"), body.approved === true);
			return send(res, answered ? 200 : 404, { ok: answered });
		}
		case "/api/mcp/list":
			return send(res, 200, { servers: serverViews() });
		case "/api/mcp/preview": {
			// What a paste would add, while the user is still pasting.
			const parsed = parsePaste(stringField(body, "text"));
			if ("error" in parsed) return send(res, 200, { error: parsed.error });
			const existing = new Set(serverViews().map((server) => server.name));
			return send(res, 200, {
				servers: parsed.servers.map(({ name, config }) => ({ name, summary: serverSummary(config), replaces: existing.has(name) })),
			});
		}
		case "/api/mcp/add": {
			const parsed = parsePaste(stringField(body, "text"));
			if ("error" in parsed) return send(res, 400, { error: parsed.error || "先把配置贴进来" });
			addServers(parsed.servers);
			// Lists the tools before answering, so the dialog can say whether they work.
			const results = await Promise.all(parsed.servers.map(async ({ name }) => ({ name, ...(await probeAndRemember(name)) })));
			companion?.reloadTools();
			return send(res, 200, { results, servers: serverViews() });
		}
		case "/api/mcp/enable": {
			const name = stringField(body, "name");
			setServerEnabled(name, body.enabled === true);
			if (body.enabled === true) void probeAndRemember(name);
			companion?.reloadTools();
			return send(res, 200, { servers: serverViews() });
		}
		case "/api/mcp/tool":
			setToolEnabled(stringField(body, "name"), stringField(body, "tool"), body.enabled === true);
			companion?.reloadTools();
			return send(res, 200, { servers: serverViews() });
		case "/api/mcp/remove":
			removeServer(stringField(body, "name"));
			companion?.reloadTools();
			return send(res, 200, { servers: serverViews() });
		case "/api/mcp/retry":
			await probeAndRemember(stringField(body, "name"));
			companion?.reloadTools();
			return send(res, 200, { servers: serverViews() });
		case "/api/skills/list":
			return send(res, 200, { skills: listSkills() });
		case "/api/skills/read": {
			// What the skill says now, to fill the dialog with; only her own skills can be opened for editing.
			const read = safeSkill(() => readSkill(stringField(body, "folder")));
			return "error" in read ? send(res, 404, read) : send(res, 200, read);
		}
		case "/api/skills/update": {
			const updated = safeSkill((): { ok: true } => {
				updateSkill(stringField(body, "folder"), stringField(body, "description"), stringField(body, "body"));
				return { ok: true };
			});
			if ("error" in updated) return send(res, 400, updated);
			companion?.reloadTools();
			return send(res, 200, { skills: listSkills() });
		}
		case "/api/skills/create":
			createSkill(stringField(body, "name").trim(), stringField(body, "description"), stringField(body, "body"));
			companion?.reloadTools();
			return send(res, 200, { skills: listSkills() });
		case "/api/skills/remove":
			removeSkill(stringField(body, "folder"));
			companion?.reloadTools();
			return send(res, 200, { skills: listSkills() });
		case "/api/skills/upload": {
			const [picked] = await choosePaths('choose file with prompt "选一个 skill 的 zip 包" of type {"zip", "public.zip-archive"}');
			if (!picked) return send(res, 200, { cancelled: true, skills: listSkills() });
			const result = await installZip(picked);
			if (result.installed.length) companion?.reloadTools();
			return send(res, 200, { ...result, skills: listSkills() });
		}
		case "/api/backup/summary":
			return send(res, 200, { parts: localSummary() });
		case "/api/backup/export": {
			const parts = partsOf(body);
			if (parts.length === 0) return send(res, 400, { error: "至少选一项" });
			const target = await chooseSaveTarget("把如心的记录存到哪里", `如心备份-${dayStamp()}.zip`);
			if (!target) return send(res, 200, { cancelled: true });
			const path = target.toLowerCase().endsWith(".zip") ? target : `${target}.zip`;
			const exported = await exportTo(path, parts);
			return send(res, 200, { path, parts: exported });
		}
		case "/api/backup/pick": {
			const [picked] = await choosePaths('choose file with prompt "选一个如心导出的 zip 包" of type {"zip", "public.zip-archive"}');
			if (!picked) return send(res, 200, { cancelled: true });
			try {
				return send(res, 200, await stage(picked));
			} catch (error) {
				return send(res, 422, { error: error instanceof Error ? error.message : String(error) });
			}
		}
		case "/api/backup/discard":
			discardStaged();
			return send(res, 200, {});
		case "/api/backup/import":
			return importBackup(res, stringField(body, "id"), partsOf(body));
		case "/api/tasks":
			return send(res, 200, { tasks: delegation.list() });
		case "/api/reminders":
			return send(res, 200, { reminders: listReminders() });
		case "/api/reminders/save": {
			// Trust boundary: every field comes from the page; the same rules as 如心's set_reminder apply.
			const saved = safeSkill((): { reminder: Reminder } => {
				const id = stringField(body, "id");
				const input = {
					text: stringField(body, "text"),
					repeat: repeatOf(body.repeat),
					at: numberField(body.at),
					// Checked against 0-6 in reminders.ts; only the shape is taken here.
					weekdays: Array.isArray(body.weekdays) ? (body.weekdays as number[]) : undefined,
					monthDay: numberField(body.monthDay),
					hour: numberField(body.hour, 9),
					minute: numberField(body.minute, 0),
					on: body.on !== false,
					by: "user" as const,
				};
				return { reminder: id ? updateReminder(id, input) : addReminder(input) };
			});
			if ("error" in saved) return send(res, 400, saved);
			return send(res, 200, { reminders: listReminders() });
		}
		case "/api/reminders/toggle": {
			const toggled = safeSkill(() => ({ reminder: toggleReminder(stringField(body, "id"), body.on === true) }));
			if ("error" in toggled) return send(res, 400, toggled);
			return send(res, 200, { reminders: listReminders() });
		}
		case "/api/reminders/remove": {
			const removed = safeSkill((): { ok: true } => {
				deleteReminder(stringField(body, "id"));
				return { ok: true };
			});
			if ("error" in removed) return send(res, 400, removed);
			return send(res, 200, { reminders: listReminders() });
		}
		case "/api/tasks/stop":
			await delegation.stop(stringField(body, "id"), "user");
			return send(res, 200, { tasks: delegation.list() });
		case "/api/files/reveal": {
			// Trust boundary: a path from a 修改记录 card, as the tool call wrote it; Finder only shows it, nothing runs.
			const file = resolveToolPath(stringField(body, "path"), homedir());
			if (!existsSync(file)) return send(res, 404, { error: "这个文件已经不在了" });
			spawn("open", ["-R", file], { stdio: "ignore" }).on("error", () => {});
			return send(res, 200, {});
		}
		case "/api/tasks/remove":
			await delegation.remove(stringField(body, "id"));
			return send(res, 200, { tasks: delegation.list() });
		case "/api/agents/list":
			return send(res, 200, agentsView());
		case "/api/agents/save": {
			// Only skills that exist and MCP tools that are on can be bound; anything else is dropped.
			const binding = checkBinding(body.skills, body.mcp);
			// `by` stays as the page never sends it; `parallel` is the one knob the page may set.
			saveAgent({
				id: stringField(body, "id") || undefined,
				name: stringField(body, "name"),
				description: stringField(body, "description"),
				tools: body.tools,
				skills: binding.skills,
				mcp: binding.mcp,
				parallel: body.parallel === true,
			});
			return send(res, 200, agentsView());
		}
		case "/api/agents/remove":
			removeAgent(stringField(body, "id"));
			return send(res, 200, agentsView());
		case "/api/stop":
			await companion?.stop();
			return send(res, 200, { ok: true });
		case "/api/rewind":
			return rewind(res, stringField(body, "id"));
		case "/api/draft":
			saveDraft(stringField(body, "text"), body.attachments);
			return send(res, 200, { ok: true });
		default:
			return send(res, 404, { error: "not found" });
	}
}

/** How many chat lines the page loads at once: the newest ones first, older ones when it scrolls to the top. */
const HISTORY_PAGE = 30;

/**
 * Up to HISTORY_PAGE lines that come right before index `before` of the full history (the newest ones without it),
 * with the index of the first one, so the page can ask for the lines before that next.
 */
function historyPage(before?: number): { lines: ChatLine[]; start: number } {
	const all = companion?.history() ?? [];
	const end = before === undefined ? all.length : Math.min(before, all.length);
	const start = Math.max(0, end - HISTORY_PAGE);
	return { lines: all.slice(start, end), start };
}

/** The same page of a task's chat. */
function taskPage(id: string, before?: number): { lines: ChatLine[]; start: number } {
	const all = delegation.history(id);
	const end = before === undefined ? all.length : Math.min(before, all.length);
	const start = Math.max(0, end - HISTORY_PAGE);
	return { lines: all.slice(start, end), start };
}

/** 设置 > 代理: the agents, and what an agent of the user's can be bound to. */
function agentsView() {
	const can = bindable();
	return { agents: listAgents(), skills: can.skills.map((skill) => skill.name), servers: can.servers, tools: OPTIONAL_TOOLS };
}

function state() {
	const page = historyPage();
	return {
		configured: connection !== undefined,
		connection: connection && {
			baseUrl: connection.baseUrl,
			protocol: connection.protocol,
			model: connection.model,
			vision: connection.vision === true,
			apiKey: maskKey(connection.apiKey),
		},
		ready: companion !== undefined,
		startError,
		busy: companion?.busy ?? false,
		status: companion?.status ?? "在线",
		history: page.lines,
		historyStart: page.start,
		approvals: gate.open(),
		focus: shown(focusedFolders()),
		// A question of hers the user has not answered: its buttons and the glowing input come back after a reload.
		ask: companion?.pendingAsk() ?? null,
		trust,
		tasks: delegation.list(),
		draft: loadDraft(),
	};
}

/**
 * Takes the conversation back to before user message `id`: it and everything after it leave the session file (a copy
 * of the file goes to backups first), and her session is opened again on what is left, so her context is that too.
 * Answers with the message's words and attachments, for the input. Only while she is idle and nothing waits on the user.
 */
async function rewind(res: ServerResponse, id: string): Promise<void> {
	if (!companion || !connection) return send(res, 409, { error: startError ?? "还没连上模型" });
	if (!companion.idle || gate.open().length > 0) return send(res, 409, { error: "如心正在忙，等她停下来再撤销" });
	const target = companion.rewindTarget(id);
	if (!target) return send(res, 404, { error: "找不到这条消息，可能已经撤销过了" });
	// Closed first, so nothing of hers writes into the file while it is cut.
	gate.rejectAll();
	companion.dispose();
	companion = undefined;
	stopReminders();
	let problem: string | undefined;
	try {
		cutFrom(target.file, id);
	} catch (error) {
		problem = error instanceof Error ? error.message : String(error);
	}
	await start(connection);
	if (problem) return send(res, 500, { error: `撤销没成功：${problem}` });
	send(res, 200, { text: target.text, attachments: target.attachments });
}

/** Step one of setup: is the address reachable, is the key accepted, which models are there. */
async function check(res: ServerResponse, body: Record<string, unknown>): Promise<void> {
	const input = credentials(body);
	if ("error" in input) return send(res, 400, input);
	const result = await checkEndpoint(input.baseUrl, input.apiKey);
	if (!result.ok) return send(res, 422, { error: explain(result.problem, result.detail) });
	send(res, 200, { models: result.models, windows: result.windows, protocol: result.protocol, baseUrl: result.baseUrl });
}

/**
 * Step two: saves the connection and starts the chat. A listed model comes with its protocol and base URL;
 * a typed one is first tried with a tiny request, which also tells the protocol.
 */
async function setup(res: ServerResponse, body: Record<string, unknown>): Promise<void> {
	const input = credentials(body);
	if ("error" in input) return send(res, 400, input);
	const model = stringField(body, "model").trim();
	if (!model) return send(res, 400, { error: "选一个模型吧" });
	const listed = stringField(body, "protocol");
	// Trust boundary: the page passes on the window the model list stated, if any.
	const contextWindow = resolveWindow(model, plausible(body.contextWindow) ? body.contextWindow : undefined);
	let next: Connection;
	if (listed === "openai-completions" || listed === "anthropic-messages") {
		next = { baseUrl: input.baseUrl, apiKey: input.apiKey, protocol: listed, model, contextWindow };
	} else {
		const probe = await probeModel(input.baseUrl, input.apiKey, model);
		if (!probe.ok) return send(res, 422, { error: explain(probe.problem, probe.detail) });
		next = { baseUrl: probe.baseUrl, apiKey: input.apiKey, protocol: probe.protocol, model, contextWindow };
	}
	next = await withVision(next);
	saveConnection(next);
	connection = next;
	await start(next);
	if (startError) return send(res, 500, { error: startError });
	send(res, 200, state());
}

/** The connection with whether its model takes images; unchanged when the endpoint could not be asked. */
async function withVision(next: Connection): Promise<Connection> {
	const vision = await probeVision(next.baseUrl, next.apiKey, next.protocol, next.model);
	console.log(`[serene] ${next.model} ${vision === undefined ? "could not be asked about images" : vision ? "takes images" : "takes text only"}`);
	return vision === undefined ? next : { ...next, vision };
}

/** 设置 > 初始化: forgets the connection but keeps the chat history; the page then quits the app. */
async function reset(res: ServerResponse): Promise<void> {
	gate.rejectAll();
	companion?.dispose();
	companion = undefined;
	connection = undefined;
	startError = undefined;
	clearConnection();
	send(res, 200, { ok: true });
	// Without the macOS app there is no one else to quit, so the server goes itself.
	if (!IN_SHELL) setTimeout(shutdown, 200);
}

/** The parts a backup request names, the unknown ones left out. */
function partsOf(body: Record<string, unknown>): Part[] {
	return Array.isArray(body.parts) ? [...new Set(body.parts.filter(isPart))] : [];
}

function dayStamp(): string {
	const now = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
}

/**
 * 设置 > 记忆 > 导入. Imported chat replaces the conversation, so 如心's session is closed while its files change and
 * opened again on the imported ones; memory is read afresh on every turn and needs nothing.
 */
async function importBackup(res: ServerResponse, id: string, parts: Part[]): Promise<void> {
	if (parts.length === 0) return send(res, 400, { error: "至少选一项" });
	const chat = parts.includes("chat");
	if (chat && companion?.busy) return send(res, 409, { error: "如心正在忙，等她说完再导入聊天记录" });
	if (chat) {
		gate.rejectAll();
		companion?.dispose();
		companion = undefined;
		stopReminders();
	}
	let result: ReturnType<typeof importStaged> | undefined;
	let problem: string | undefined;
	try {
		result = importStaged(id, parts, {
			openTask: (task) => delegation.taskState(task) === "open",
			importTasks: (records) => delegation.importTasks(records),
		});
	} catch (error) {
		problem = error instanceof Error ? error.message : String(error);
	}
	// Back before answering, so the chat the page opens next is the imported one.
	if (chat && connection) await start(connection);
	if (problem) return send(res, 422, { error: problem });
	send(res, 200, result);
}

/** The address and key from a setup request; an empty key means "keep the saved one". */
function credentials(body: Record<string, unknown>): { baseUrl: string; apiKey: string } | { error: string } {
	const baseUrl = stringField(body, "baseUrl").trim();
	const apiKey = stringField(body, "apiKey").trim() || connection?.apiKey || "";
	if (!baseUrl) return { error: "API 地址还空着" };
	if (!isHttpUrl(baseUrl)) return { error: "地址要以 http:// 或 https:// 开头" };
	if (!apiKey) return { error: "秘钥还空着" };
	return { baseUrl, apiKey };
}

/** One friendly sentence per failure; the technical detail goes to the log. */
function explain(problem: Problem, detail: string): string {
	console.error(`[serene] check failed: ${problem} ${detail}`);
	switch (problem) {
		case "auth":
			return "秘钥没通过，对方不认。看看是不是复制漏了几位，或者已经过期了。";
		case "model":
			return "对方不认识这个模型名，再核对一下拼写。";
		case "endpoint":
			return "这个地址有回应，但不像模型接口。很多服务的地址以 /v1 结尾，可以试试。";
		case "unreachable":
			if (detail === "ENOTFOUND" || detail === "EAI_AGAIN") return "找不到这个地址，看看有没有拼错。";
			if (detail === "ECONNREFUSED") return "这个地址上没有服务在响应。";
			if (detail === "TIMEOUT") return "等了好一会儿没回音。网络可能不通，或者需要开代理。";
			if (detail === "CERT") return "这个地址的证书有问题，连不安全。";
			return "连不上这个地址，检查一下网络和地址。";
	}
}

async function start(next: Connection): Promise<void> {
	gate.rejectAll();
	companion?.dispose();
	companion = undefined;
	startError = undefined;
	stopReminders();
	try {
		await delegation.connect(next);
		companion = await openCompanion(next, gate, broadcast, learnWindow, delegation);
		delegation.mainReady();
		// Reminders fire into whoever runs now; started once the companion exists, stopped when it goes.
		startReminders({
			// A late one carries what it was and how late, so the gate asks before she acts on it.
			fire: (text, reminder, missed) => {
				companion?.reminderFired(text, missed ? `${clipped(reminder.text)}（${missed}）` : undefined);
			},
		});
	} catch (error) {
		startError = error instanceof Error ? error.message : String(error);
		console.error("[serene] start failed:", startError);
	}
}

/** Stores a context window an overflow error revealed and reopens the session with it; history continues. */
function learnWindow(window: number): void {
	if (!connection || window >= connection.contextWindow) return;
	const next: Connection = { ...connection, contextWindow: window };
	console.log(`[serene] context window of ${next.model} is ${window}`);
	saveConnection(next);
	connection = next;
	// Called from the session's own event; reopen after it has returned.
	setTimeout(() => void start(next), 0);
}

function openEvents(res: ServerResponse): void {
	res.writeHead(200, {
		"content-type": "text/event-stream; charset=utf-8",
		"cache-control": "no-store",
		connection: "keep-alive",
	});
	res.write(": hi\n\n");
	clients.add(res);
	const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
	res.on("close", () => {
		clearInterval(ping);
		clients.delete(res);
	});
}

function broadcast(event: ServerEvent): void {
	const frame = `data: ${JSON.stringify(event)}\n\n`;
	for (const client of clients) client.write(frame);
}

function send(res: ServerResponse, status: number, value: unknown): void {
	res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
	res.end(JSON.stringify(value));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
	let size = 0;
	const chunks: Buffer[] = [];
	for await (const chunk of req as AsyncIterable<Buffer>) {
		size += chunk.length;
		if (size > MAX_BODY_BYTES) throw new Error("request too large");
		chunks.push(chunk);
	}
	if (chunks.length === 0) return {};
	// Trust boundary: request body from the page.
	const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringField(body: Record<string, unknown>, key: string): string {
	const value = body[key];
	return typeof value === "string" ? value : "";
}

/** Runs a skill operation, returning its friendly error instead of a 500. */
function safeSkill<T>(work: () => T): T | { error: string } {
	try {
		return work();
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

/** A repeat word from the page, or "once" when it is none of the known ones. */
function repeatOf(value: unknown): "once" | "daily" | "weekly" | "monthly" {
	return value === "daily" || value === "weekly" || value === "monthly" ? value : "once";
}

/** A finite non-negative number from the page, or the fallback. */
function numberField(value: unknown, fallback = 0): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function isHttpUrl(value: string): boolean {
	try {
		const { protocol } = new URL(value);
		return protocol === "http:" || protocol === "https:";
	} catch {
		return false;
	}
}

function sameToken(candidate: string): boolean {
	const a = Buffer.from(candidate);
	const b = Buffer.from(TOKEN);
	return a.length === b.length && timingSafeEqual(a, b);
}

/** Opens the page as a standalone app window when Chrome is installed, else in the default browser. Setup is 3:2, chat is tall. */
function openWindow(url: string): void {
	const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
	if (process.platform === "darwin" && existsSync(chrome)) {
		const profile = join(DATA_DIR, "window");
		spawn(chrome, [`--app=${url}`, `--user-data-dir=${profile}`, `--window-size=${connection ? "460,760" : "720,480"}`, "--no-first-run"], {
			detached: true,
			stdio: "ignore",
		}).unref();
		return;
	}
	const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
	spawn(opener, [url], { detached: true, stdio: "ignore" }).unref();
}
