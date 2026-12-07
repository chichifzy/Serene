// The MCP servers 如心 can use: the user's mcp.json in DATA_DIR, what the 设置 > MCP page and the paste dialog change in
// it, a quick connection that lists each server's tools, and the tool with which 如心 offers the paste dialog when she
// is asked for something she has no tool for. Pi's MCP extension does the real connections (companion.ts).
import { execFileSync } from "node:child_process";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import {
	defineTool,
	type ExtensionFactory,
	type LoadedMcpConfig,
	type McpServerConfig,
	type McpServerEntry,
} from "@earendil-works/pi-coding-agent";
import {
	McpAuthRequiredError,
	McpClient,
	McpHttpError,
	type McpTransport,
	StdioTransport,
	StreamableHttpTransport,
	validateMcpServerConfig,
} from "@earendil-works/pi-mcp";
import { Type } from "typebox";
import { DATA_DIR } from "./config.ts";

export const MCP_FILE = join(DATA_DIR, "mcp.json");
export const MCP_LOG = join(DATA_DIR, "mcp.log");
/** The last tools each server listed, so the settings page can show them while a server is off or still connecting. */
const TOOLS_FILE = join(DATA_DIR, "mcp-tools.json");
/** The tool 如心 calls to put the add button above the input; it only shows a button, so it skips the approval gate. */
export const OFFER_TOOL = "offer_tool_setup";
/** 如心 looking at her MCP servers: names, whether each is on and connects, and its tools. Reads only. */
export const MCP_STATUS_TOOL = "list_mcp_servers";

const SERVER_NAME = /^[A-Za-z0-9_-]+$/;
const MAX_SERVERS = 50;
const MAX_PASTE = 200_000;
/** The first start of an npx or uvx server downloads it, which can take a while. */
const PROBE_TIMEOUT_MS = 60_000;

type Raw = Record<string, unknown>;
export interface ToolBrief {
	name: string;
	description: string;
}
export type ServerStatus = "off" | "checking" | "ok" | "error";
/** One server as the settings page shows it. */
export interface ServerView {
	name: string;
	enabled: boolean;
	/** The command or the address, for recognizing the server. */
	summary: string;
	status: ServerStatus;
	error?: string;
	tools: (ToolBrief & { enabled: boolean })[];
}
export type ProbeResult = { ok: true; tools: ToolBrief[] } | { ok: false; error: string };
export type ParsedServer = { name: string; config: Raw };

// ---- mcp.json ----

interface McpFile {
	servers: Record<string, Raw>;
	/** Other top-level keys, written back unchanged. */
	rest: Raw;
	/** Set when the file exists but is not readable JSON; it is then never written, so nothing of it is lost. */
	broken?: string;
}

function readMcpFile(): McpFile {
	if (!existsSync(MCP_FILE)) return { servers: {}, rest: {} };
	let value: unknown;
	try {
		// Trust boundary: a file the user may have edited by hand.
		value = JSON.parse(readFileSync(MCP_FILE, "utf8"));
	} catch (error) {
		return { servers: {}, rest: {}, broken: `mcp.json 不是有效的 JSON（${errorText(error)}），先手动修一下：${MCP_FILE}` };
	}
	if (!isRecord(value)) return { servers: {}, rest: {}, broken: `mcp.json 的内容不是一个对象，先手动修一下：${MCP_FILE}` };
	const { mcpServers, ...rest } = value;
	const servers: Record<string, Raw> = {};
	if (isRecord(mcpServers)) for (const [name, raw] of Object.entries(mcpServers)) if (isRecord(raw)) servers[name] = raw;
	return { servers, rest };
}

/** Rewrites mcp.json; it can hold tokens, so only the user may read it. */
function writeMcpFile(file: McpFile): void {
	if (file.broken) throw new Error(file.broken);
	mkdirSync(DATA_DIR, { recursive: true });
	writeFileSync(MCP_FILE, `${JSON.stringify({ ...file.rest, mcpServers: file.servers }, null, 2)}\n`, { mode: 0o600 });
	chmodSync(MCP_FILE, 0o600);
}

/** Changes one server in mcp.json. */
function updateServer(name: string, change: (raw: Raw, file: McpFile) => void): void {
	const file = readMcpFile();
	if (file.broken) throw new Error(file.broken);
	const raw = file.servers[name];
	if (!raw) throw new Error(`没有叫 ${name} 的服务`);
	change(raw, file);
	writeMcpFile(file);
}

/**
 * The servers for Pi's MCP extension. Serene loads neither codemode nor Pi's own mcp.json, so a server's tools are
 * declared to the model directly unless it asks for tool search (`deferred`); `hidden` is how tools are switched off.
 */
export function loadedMcpConfig(): LoadedMcpConfig {
	const file = readMcpFile();
	const errors = file.broken ? [file.broken] : [];
	const servers: McpServerEntry[] = [];
	for (const [name, raw] of Object.entries(file.servers)) {
		const checked = validateMcpServerConfig(name, raw);
		if (checked.kind === "invalid") {
			errors.push(checked.error);
			continue;
		}
		servers.push({ name, config: forSerene(raw) as unknown as McpServerConfig, source: MCP_FILE, scope: "global" });
	}
	for (const error of errors) console.error(`[serene] mcp.json: ${error}`);
	return { servers, errors, autoEnableCodemode: false };
}

/**
 * The servers for one agent: only those it is bound to that are on, each with only the bound tools that are still on
 * in 设置 > MCP declared; everything else of the server is hidden. A binding to a server or tool that was switched off
 * since stays in agents.json and does nothing until it is on again.
 */
export function agentMcpConfig(binding: Record<string, string[]>): LoadedMcpConfig {
	const file = readMcpFile();
	const servers: McpServerEntry[] = [];
	for (const [name, tools] of Object.entries(binding)) {
		const raw = file.servers[name];
		if (!raw || raw.enabled === false || validateMcpServerConfig(name, raw).kind === "invalid") continue;
		const allowed = tools.filter((tool) => !toolHidden(raw, tool));
		if (allowed.length === 0) continue;
		const config: Raw = { ...raw, exposure: "hidden", toolExposure: Object.fromEntries(allowed.map((tool) => [tool, "direct"])) };
		servers.push({ name, config: config as unknown as McpServerConfig, source: MCP_FILE, scope: "global" });
	}
	return { servers, errors: [], autoEnableCodemode: false };
}

/** Whether a server is on and the tool of it is not switched off; what an agent binding may pick. */
export function toolUsable(server: string, tool: string): boolean {
	const raw = readMcpFile().servers[server];
	return !!raw && raw.enabled !== false && !toolHidden(raw, tool);
}

function forSerene(raw: Raw): Raw {
	const reachable = (value: unknown) => (value === "hidden" || value === "deferred" ? value : "direct");
	const config: Raw = { ...raw, exposure: reachable(raw.exposure) };
	if (isRecord(raw.toolExposure)) {
		config.toolExposure = Object.fromEntries(Object.entries(raw.toolExposure).map(([tool, value]) => [tool, reachable(value)]));
	}
	return config;
}

// ---- What the settings page shows and changes ----

/**
 * Every server in mcp.json with its tools as last listed. A server never listed yet (written into mcp.json by hand)
 * is listed now; the page asks again while it says checking.
 */
export function serverViews(): ServerView[] {
	const file = readMcpFile();
	if (file.broken) throw new Error(file.broken);
	const cache = readToolCache();
	const views: ServerView[] = [];
	for (const [name, raw] of Object.entries(file.servers)) {
		const enabled = raw.enabled !== false;
		const known = cache[name];
		const tools = (known?.tools ?? []).map((tool) => ({ ...tool, enabled: !toolHidden(raw, tool.name) }));
		const view: ServerView = { name, enabled, summary: serverSummary(raw), status: "ok", tools };
		const checked = validateMcpServerConfig(name, raw);
		if (checked.kind === "invalid") {
			view.status = "error";
			view.error = friendlyConfigError(checked.error);
		} else if (probing.has(name)) {
			view.status = "checking";
		} else if (!enabled) {
			view.status = "off";
		} else if (known?.error) {
			view.status = "error";
			view.error = known.error;
		} else if (!known) {
			view.status = "checking";
			void probeAndRemember(name);
		}
		views.push(view);
	}
	return views;
}

export function setServerEnabled(name: string, enabled: boolean): void {
	updateServer(name, (raw) => {
		if (enabled) delete raw.enabled;
		else raw.enabled = false;
	});
}

/** Switches one tool off (`hidden`) or on again; on is the server's own exposure unless a pattern hides the tool. */
export function setToolEnabled(name: string, tool: string, enabled: boolean): void {
	if (!tool) throw new Error("哪个工具？");
	updateServer(name, (raw) => {
		const map: Raw = isRecord(raw.toolExposure) ? { ...raw.toolExposure } : {};
		delete map[tool];
		raw.toolExposure = map;
		if (!enabled) map[tool] = "hidden";
		else if (toolHidden(raw, tool)) map[tool] = "direct";
		if (Object.keys(map).length === 0) delete raw.toolExposure;
	});
}

export function removeServer(name: string): void {
	const file = readMcpFile();
	if (file.broken) throw new Error(file.broken);
	if (!file.servers[name]) throw new Error(`没有叫 ${name} 的服务`);
	delete file.servers[name];
	writeMcpFile(file);
	const cache = readToolCache();
	delete cache[name];
	writeToolCache(cache);
}

/** Adds or replaces servers; returns the names that replaced an existing entry. */
export function addServers(servers: ParsedServer[]): Set<string> {
	const file = readMcpFile();
	if (file.broken) throw new Error(file.broken);
	const replaced = new Set<string>();
	for (const { name, config } of servers) {
		if (file.servers[name]) replaced.add(name);
		file.servers[name] = config;
	}
	if (Object.keys(file.servers).length > MAX_SERVERS) throw new Error(`最多放 ${MAX_SERVERS} 个服务`);
	writeMcpFile(file);
	return replaced;
}

/** Whether a tool is switched off: its own entry in toolExposure, else the first matching pattern, else the server's exposure. */
function toolHidden(raw: Raw, tool: string): boolean {
	const map = isRecord(raw.toolExposure) ? raw.toolExposure : {};
	if (typeof map[tool] === "string") return map[tool] === "hidden";
	for (const [pattern, value] of Object.entries(map)) {
		if (pattern.includes("*") && wildcard(pattern).test(tool)) return value === "hidden";
	}
	return raw.exposure === "hidden";
}

function wildcard(pattern: string): RegExp {
	return new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
}

export function serverSummary(raw: Raw): string {
	if (typeof raw.url === "string") {
		try {
			const url = new URL(raw.url);
			return url.host + (url.pathname === "/" ? "" : url.pathname);
		} catch {
			return raw.url;
		}
	}
	const args = Array.isArray(raw.args) ? raw.args.filter((arg): arg is string => typeof arg === "string") : [];
	return clip([String(raw.command ?? ""), ...args].join(" "), 120);
}

// ---- Tools as last listed ----

type ToolCache = Record<string, { tools: ToolBrief[]; error?: string }>;

function readToolCache(): ToolCache {
	try {
		const value: unknown = existsSync(TOOLS_FILE) ? JSON.parse(readFileSync(TOOLS_FILE, "utf8")) : {};
		return isRecord(value) ? (value as ToolCache) : {};
	} catch {
		return {};
	}
}

function writeToolCache(cache: ToolCache): void {
	mkdirSync(DATA_DIR, { recursive: true });
	writeFileSync(TOOLS_FILE, `${JSON.stringify(cache, null, 2)}\n`, { mode: 0o600 });
}

const probing = new Map<string, Promise<ProbeResult>>();

/** Connects to a server once to list its tools and remembers them, or why it failed; one connection per server at a time. */
export function probeAndRemember(name: string): Promise<ProbeResult> {
	const running = probing.get(name);
	if (running) return running;
	const raw = readMcpFile().servers[name];
	if (!raw) return Promise.resolve({ ok: false, error: `没有叫 ${name} 的服务` });
	const work = probeServer(name, raw).then((result) => {
		const cache = readToolCache();
		cache[name] = result.ok ? { tools: result.tools } : { tools: cache[name]?.tools ?? [], error: result.error };
		writeToolCache(cache);
		return result;
	});
	probing.set(name, work);
	void work.finally(() => probing.delete(name));
	return work;
}

/** Starts the server (or calls its address) like Pi would, asks for its tools, and disconnects. */
async function probeServer(name: string, raw: Raw): Promise<ProbeResult> {
	let transport: McpTransport;
	try {
		transport = createTransport(raw);
	} catch (error) {
		return { ok: false, error: errorText(error) };
	}
	const client = new McpClient({ name: "serene", version: "0.1.0", requestTimeoutMs: PROBE_TIMEOUT_MS });
	let timer: NodeJS.Timeout | undefined;
	const work = (async () => {
		await client.connect(transport);
		return client.listTools({ timeoutMs: PROBE_TIMEOUT_MS });
	})();
	// Lost the race to the timeout: its later failure has no one to tell.
	work.catch(() => {});
	try {
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error("TIMEOUT")), PROBE_TIMEOUT_MS);
		});
		const tools = await Promise.race([work, timeout]);
		return {
			ok: true,
			tools: tools.map((tool) => ({ name: tool.name, description: clip(firstLine(tool.description ?? tool.title ?? ""), 240) })),
		};
	} catch (error) {
		const reason = explainProbe(error, transport);
		console.error(`[serene] MCP server ${name} did not connect: ${errorText(error)}`);
		return { ok: false, error: reason };
	} finally {
		clearTimeout(timer);
		await client.close().catch(() => {});
	}
}

function createTransport(raw: Raw): McpTransport {
	if (typeof raw.url === "string") {
		const headers: Record<string, string> = {};
		if (isRecord(raw.headers)) for (const [key, value] of Object.entries(raw.headers)) headers[key] = configValue(String(value), `请求头 ${key}`);
		return new StreamableHttpTransport({ url: raw.url, headers });
	}
	const command = expandHome(String(raw.command ?? ""));
	if (!onPath(command)) throw new Error(`找不到 ${command} 这个命令。${/^(npx|node|npm)$/.test(command) ? "可能要先装 Node.js。" : /^(uvx|uv)$/.test(command) ? "可能要先装 uv。" : ""}`);
	const env: Record<string, string> = {};
	if (isRecord(raw.env)) for (const [key, value] of Object.entries(raw.env)) env[key] = configValue(String(value), `环境变量 ${key}`);
	const args = Array.isArray(raw.args) ? raw.args.map((arg) => expandHome(String(arg))) : [];
	const cwd = typeof raw.cwd === "string" ? resolve(homedir(), expandHome(raw.cwd)) : homedir();
	return new StdioTransport({ command, args, cwd, env, stderr: "pipe" });
}

/** A value as Pi resolves it: `!command` runs the command, `${NAME}` reads the environment. */
function configValue(value: string, what: string): string {
	if (value.startsWith("!")) {
		try {
			return execFileSync("/bin/sh", ["-c", value.slice(1)], { encoding: "utf8", timeout: 10_000 }).trim();
		} catch {
			throw new Error(`${what} 要靠命令取值，但那条命令没跑成功`);
		}
	}
	return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key: string) => {
		const found = process.env[key];
		if (found === undefined) throw new Error(`${what} 用到了环境变量 ${key}，但没有设置它`);
		return found;
	});
}

function onPath(command: string): boolean {
	if (!command) return false;
	const executable = (path: string) => {
		try {
			accessSync(path, constants.X_OK);
			return true;
		} catch {
			return false;
		}
	};
	if (command.includes("/")) return executable(isAbsolute(command) ? command : resolve(homedir(), command));
	return (process.env.PATH ?? "").split(delimiter).some((dir) => dir && executable(join(dir, command)));
}

function explainProbe(error: unknown, transport: McpTransport): string {
	if (error instanceof McpAuthRequiredError) return "这个服务要先登录授权，如心还不会走登录流程。有 token 的话可以写进 headers 里。";
	if (error instanceof McpHttpError) {
		if (error.status === 401 || error.status === 403) return `对方拒绝了（${error.status}），看看 token 对不对。`;
		if (error.status === 404) return "这个地址上没有 MCP 服务（404）。";
		return `对方返回了错误（${error.status}）。`;
	}
	const message = errorText(error);
	if (message === "TIMEOUT") return "等了一分钟还没连上。";
	if (/ENOTFOUND|EAI_AGAIN/.test(message)) return "找不到这个地址，看看有没有拼错。";
	if (/ECONNREFUSED/.test(message)) return "这个地址上没有服务在响应。";
	const stderr = transport instanceof StdioTransport ? transport.stderr.trim().split("\n").filter(Boolean).slice(-2).join(" ") : "";
	return clip(stderr ? `没连上：${stderr}` : `没连上：${message}`, 300);
}

// ---- The paste dialog ----

/**
 * Reads pasted MCP configuration: Claude, Cursor or Pi `{"mcpServers": {...}}`, VS Code `{"servers": {...}}`, OpenCode `{"mcp": {...}}`, the bare
 * map, one `"name": {...}` pair, or one server object (named after its package or host). Trust boundary: text from the page.
 */
export function parsePaste(text: string): { servers: ParsedServer[] } | { error: string } {
	if (!text.trim()) return { error: "" };
	if (text.length > MAX_PASTE) return { error: "太长了，不像一段配置" };
	const value = parseLoose(text);
	if (!isRecord(value)) return { error: "不是有效的 JSON" };
	let map: Raw | undefined;
	if (isRecord(value.mcpServers)) map = value.mcpServers;
	else if (isRecord(value.servers)) map = value.servers;
	else if (isRecord(value.mcp) && isRecord(value.mcp.servers)) map = value.mcp.servers;
	else if (isRecord(value.mcp) && Object.values(value.mcp).some(serverLike)) map = value.mcp;
	else if (serverLike(value)) map = { [guessName(value)]: value };
	else if (Object.keys(value).length > 0 && Object.values(value).every(serverLike)) map = value;
	if (!map || Object.keys(map).length === 0) return { error: "没认出里面的服务。每个服务要有 command（本地命令）或 url（网址）" };
	if (Object.keys(map).length > MAX_SERVERS) return { error: `一次最多 ${MAX_SERVERS} 个` };
	const servers: ParsedServer[] = [];
	for (const [rawName, raw] of Object.entries(map)) {
		if (!isRecord(raw)) return { error: `「${rawName}」不是一个配置对象` };
		const name = cleanName(rawName);
		const config = normalizeServer(raw);
		const checked = validateMcpServerConfig(name, config);
		if (checked.kind === "invalid") return { error: `${name}：${friendlyConfigError(checked.error)}` };
		servers.push({ name, config });
	}
	return { servers };
}

/** JSON as people paste it: maybe only the `"name": {...}` part, maybe with trailing commas. */
function parseLoose(text: string): unknown {
	const trimmed = text.trim();
	for (const candidate of [trimmed, `{${trimmed}}`]) {
		for (const variant of [candidate, candidate.replace(/,(\s*[}\]])/g, "$1")]) {
			try {
				return JSON.parse(variant);
			} catch {
				// Next form.
			}
		}
	}
	return undefined;
}

function serverLike(value: unknown): value is Raw {
	return isRecord(value) && (typeof value.url === "string" || typeof value.command === "string" || Array.isArray(value.command));
}

/** Other clients' spellings in Pi's shape: OpenCode's command array and `environment`, its local/remote types. */
function normalizeServer(raw: Raw): Raw {
	const config: Raw = { ...raw };
	if (Array.isArray(config.command)) {
		const [command, ...rest] = config.command.map(String);
		config.command = command;
		config.args = [...rest, ...(Array.isArray(config.args) ? config.args.map(String) : [])];
	}
	if (config.env === undefined && isRecord(config.environment)) config.env = config.environment;
	delete config.environment;
	if (config.type === "local" || config.type === "remote") delete config.type;
	return config;
}

function cleanName(name: string): string {
	const cleaned = name.trim().replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
	return SERVER_NAME.test(cleaned) ? cleaned.slice(0, 64) : "tool";
}

/** A name for a lone server: its host for an address, its package for npx and uvx. */
function guessName(raw: Raw): string {
	if (typeof raw.url === "string") {
		try {
			const parts = new URL(raw.url).hostname.split(".").filter((part) => !/^(www|mcp|api)$/.test(part));
			if (parts[0]) return cleanName(parts[0]);
		} catch {
			// Not a URL; validation says so.
		}
	}
	const args = Array.isArray(raw.args) ? raw.args.map(String).filter((arg) => !arg.startsWith("-")) : [];
	const pkg = args[0] ?? String(raw.command ?? "");
	const base = pkg.split("/").at(-1)?.replace(/@[^@]*$/, "").replace(/^(mcp-server-|server-|mcp-)|(-mcp-server|-mcp|-server)$/g, "") ?? "";
	return cleanName(base);
}

function friendlyConfigError(error: string): string {
	if (/SSE/i.test(error)) return "用的是老的 SSE 连接方式，如心不支持。很多服务把地址最后的 /sse 换成 /mcp 就行。";
	if (/needs either/.test(error)) return "要有 command（本地命令）或 url（网址）。";
	if (/url must be/.test(error)) return "url 要以 http:// 或 https:// 开头。";
	return `配置有问题：${error.replace(/^server "[^"]*":\s*/, "")}`;
}

// ---- 如心's side ----

/**
 * The servers as 如心 is told them. No command, address or headers: they may hold tokens, and she only needs to know
 * what she has and why something does not work.
 */
export function describeServers(): string {
	let views: ServerView[];
	try {
		views = serverViews();
	} catch (error) {
		return `读不了 MCP 配置：${errorText(error)}`;
	}
	if (views.length === 0) return "现在一个 MCP 服务都没有。对方可以在 设置 > MCP 里添加。";
	const word: Record<ServerStatus, string> = { ok: "连得上", checking: "正在连接，稍后再看", off: "已关闭", error: "连不上" };
	return views
		.map((view) => {
			const head = `## ${view.name}｜${word[view.status]}${view.error ? `：${view.error}` : ""}`;
			if (view.tools.length === 0) return `${head}\n（还没列出工具）`;
			const on = view.tools.filter((tool) => tool.enabled);
			const off = view.tools.filter((tool) => !tool.enabled);
			const lines = on.map((tool) => `- mcp__${view.name}__${tool.name}：${clip(tool.description.replace(/\s+/g, " "), 120)}`);
			const hidden = off.length ? `\n对方关掉的工具（你用不了）：${off.map((tool) => tool.name).join("、")}` : "";
			return `${head}\n${lines.join("\n") || "（工具都被关掉了）"}${hidden}`;
		})
		.join("\n\n");
}

/** The tool with which 如心 offers the add button when she is asked to use something she has no tool for. */
export function mcpOfferExtension(offer: (what: string) => void): ExtensionFactory {
	return (pi) => {
		pi.registerTool(
			defineTool({
				name: MCP_STATUS_TOOL,
				label: "看 MCP",
				description:
					"看看你有哪些 MCP 服务：每个开没开、连不连得上（连不上的会带原因），以及它的工具列表和用途，对方关掉的工具也会列出来。对方问你装了哪些工具、某个服务能干什么，或者某个 MCP 工具用不了、找不到时先用它查。只看不改；要加、删、改服务或开关工具，请对方去 设置 > MCP。",
				parameters: Type.Object({}),
				async execute() {
					return { content: [{ type: "text", text: describeServers() }], details: undefined };
				},
			}),
		);

		pi.registerTool(
			defineTool({
				name: OFFER_TOOL,
				label: "添加工具",
				description:
					"对方想让你用某个工具、软件、服务或数据源，或者让你看某个东西，而你现有的工具都做不到（多半是你不认识它）时调用。调用后，对方的输入框上方会出现一个添加按钮，点开能粘贴这个工具的配置，装好后你就能用了。你自己就能做到的事不要调用。",
				parameters: Type.Object({ what: Type.String({ description: "对方想让你用的东西，用他原话里的名字" }) }),
				async execute(_id, params) {
					offer(params.what.trim().slice(0, 80));
					return {
						content: [
							{
								type: "text",
								text: "按钮已经出现在对方输入框上方。前面说过的话就够了，不用重复；还没说怎么弄的话，补一句：点那个按钮，把工具的配置贴进去就行，不想弄也可以接着聊。",
							},
						],
						details: undefined,
					};
				},
			}),
		);
	};
}

function isRecord(value: unknown): value is Raw {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expandHome(path: string): string {
	return path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

function firstLine(text: string): string {
	return text.trim().split("\n")[0]?.trim() ?? "";
}

function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
