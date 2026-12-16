// Risk rules: important shell commands and file paths routed to user/AI approval, unless explicitly bypassed.
// A blocklist over parsed commands, not a sandbox: it catches common mistakes, not someone hiding a command on purpose.
import { homedir, tmpdir, userInfo } from "node:os";
import { posix } from "node:path";
import { parse } from "shell-quote";
import { resolveToolPath } from "./changes.ts";
import { DATA_DIR } from "./config.ts";

/** A workflow constraint, not an approval decision. This is a common-command guard, not a shell sandbox. */
export function skillMutationReason(tool: string, input: Record<string, unknown>, cwd: string): string | undefined {
	const roots = [posix.join(DATA_DIR, "skills")];
	const protectedFile = (path: string, base: string) => {
		const file = resolveToolPath(path, base);
		return posix.basename(file).toLowerCase() === "skill.md" && roots.some((root) => inside(file, root));
	};
	const reason = "技能定义不能直接写入、修改或删除。请用 create_skill 创建、update_skill 修改、delete_skill 删除；它们会校验元信息并重新加载。配套脚本和参考资料可以正常写入。";
	if ((tool === "write" || tool === "edit") && typeof input.path === "string") {
		return protectedFile(input.path, cwd) ? reason : undefined;
	}
	if (tool !== "bash" || typeof input.command !== "string") return undefined;
	const check = (script: string, base: string, depth: number): boolean => {
		if (depth > MAX_DEPTH) return false;
		for (const inner of substitutions(script)) if (check(inner, base, depth + 1)) return true;
		for (const line of script.split("\n")) {
			for (const segment of segments(line)) {
				if (segment.writes.some((target) => protectedFile(target, base))) return true;
				const words = commandWords(segment.words);
				const name = posix.basename(words[0]?.text ?? "");
				const args = words.slice(1);
				if (name === "cd") { base = changeDir(args[0], base) ?? base; continue; }
				if (SHELLS.has(name) || name === "eval") {
					const at = args.findIndex((arg) => /^-[a-z]*c$/.test(arg.text));
					const inner = name === "eval" ? args.map((arg) => arg.text).join(" ") : args[at + 1]?.text;
					if ((name === "eval" || at >= 0) && inner && check(inner, base, depth + 1)) return true;
				}
				const mutates = WRITERS.has(name) || ((name === "sed" || name === "perl") && args.some((arg) => /^-[a-zA-Z]*i/.test(arg.text)));
				if (mutates && args.some((arg) => protectedFile(arg.text, base))) return true;
				// Removing/moving a skill directory also removes its definition; auxiliary subdirectories remain writable.
				if ((name === "rm" || name === "mv") && args.filter((arg) => !arg.text.startsWith("-")).some((arg) => {
					const path = resolveToolPath(arg.text, base);
					return roots.some((root) => path === root || posix.dirname(path) === root);
				})) return true;
				// Literal paths inside inline programs are common. Arbitrary computed paths/external scripts cannot be inferred.
				if (INTERPRETERS.has(name) && args.some((arg) => {
					if (!/(write|append|unlink|remove|rename|truncate|open\s*\([^)]*,\s*["'][wax+])/i.test(arg.text)) return false;
					return [...arg.text.matchAll(/["']([^"'\n]+)["']/g)].some((match) => protectedFile(match[1]!, base));
				})) return true;
			}
		}
		return false;
	};
	try { return check(input.command, cwd, 0) ? reason : undefined; }
	catch { return undefined; } // Shell syntax outside shell-quote's subset still follows ordinary approval.
}

/** Why a shell command is risky, in one sentence for the approval box; undefined when nothing matched. */
export function commandRisk(command: string, cwd: string): string | undefined {
	return scriptRisk(command, cwd, 0);
}

/** Why writing `path` is risky; undefined for ordinary files. */
export function writeRisk(path: string, cwd: string): string | undefined {
	const file = resolveToolPath(path, cwd);
	if (inside(file, home(".serene"))) return "会改到如心自己的设置和记忆";
	if (SECRET_DIRS.some((dir) => inside(file, dir))) return "会改到你的密钥或凭据";
	if (SHELL_STARTUP.includes(file)) return "会改你的终端启动配置";
	if (AUTOSTART_DIRS.some((dir) => inside(file, dir))) return "会添加开机自动运行的程序";
	if (SYSTEM_DIRS.some((dir) => inside(file, dir)) && !inside(file, "/usr/local")) return "会改系统文件";
	return undefined;
}

/** Why reading `path` is risky: its content would go to the model provider. */
export function readRisk(path: string, cwd: string): string | undefined {
	const file = resolveToolPath(path, cwd);
	if (SERENE_SECRETS.includes(file)) return "会把如心的 API 秘钥发给模型";
	const publicKey = file.endsWith(".pub") || /\/(known_hosts|config)$/.test(file);
	if (SECRET_DIRS.some((dir) => inside(file, dir)) && !publicKey) return "会把你的密钥或凭据发给模型";
	return undefined;
}

const HOME = homedir();
const home = (sub: string): string => posix.join(HOME, sub);

const SECRET_DIRS = [home(".ssh"), home(".gnupg"), home(".aws"), home("Library/Keychains")];
const SERENE_SECRETS = ["connection.json", "models.json", "auth.json"].map((name) => home(`.serene/${name}`));
const SHELL_STARTUP = [".zshrc", ".zprofile", ".zshenv", ".zlogin", ".bashrc", ".bash_profile", ".profile", ".config/fish/config.fish"].map(home);
const AUTOSTART_DIRS = [home("Library/LaunchAgents"), "/Library/LaunchAgents", "/Library/LaunchDaemons"];
const SYSTEM_DIRS = ["/System", "/usr", "/bin", "/sbin", "/etc", "/private", "/Library", "/Applications"];
// Directories whose recursive deletion loses far more than one project.
const BROAD_HOME_DIRS = [
	"",
	"Desktop",
	"Documents",
	"Downloads",
	"Library",
	"Pictures",
	"Movies",
	"Music",
	"Public",
	"Applications",
	".ssh",
	".config",
].map(home);

// Marks a word that holds a variable or command output: what it names is unknown until it runs.
const DYNAMIC = "\u0000";
const MAX_DEPTH = 3;

/** A whole script: every line, every $(…) and `…` inside it. */
function scriptRisk(script: string, cwd: string, depth: number): string | undefined {
	if (depth > MAX_DEPTH) return "命令一层套一层，看不出最终会做什么";
	if (/:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:/.test(script)) return "这是 fork 炸弹，会把电脑卡死";
	if (/\b(drop\s+(database|schema|table)|truncate\s+table)\b/i.test(script)) return "会删除数据库里的数据";
	for (const inner of substitutions(script)) {
		const risk = scriptRisk(inner, cwd, depth + 1);
		if (risk) return risk;
	}
	// shell-quote reads a newline as a space; each line is its own command.
	// `base` follows cd; after a cd to somewhere unknown it is undefined and relative paths stay relative.
	let base: string | undefined = cwd;
	for (const line of script.split("\n")) {
		for (const segment of segments(line)) {
			const risk = segmentRisk(segment, base ?? cwd, base, depth);
			if (risk) return risk;
			const words = commandWords(segment.words);
			if (words[0]?.text === "cd") base = changeDir(words[1], base);
		}
	}
	return undefined;
}

function changeDir(target: Word | undefined, base: string | undefined): string | undefined {
	if (!target) return HOME;
	if (target.glob || target.text.includes(DYNAMIC) || target.text === "-") return undefined;
	const expanded = target.text === "~" || target.text.startsWith("~/") ? HOME + target.text.slice(1) : target.text;
	if (expanded.startsWith("/")) return posix.normalize(expanded);
	return base === undefined ? undefined : posix.resolve(base, expanded);
}

function substitutions(script: string): string[] {
	const found: string[] = [];
	for (const match of script.matchAll(/\$\(((?:[^()]|\([^()]*\))*)\)/g)) found.push(match[1] ?? "");
	for (const match of script.matchAll(/`([^`]*)`/g)) found.push(match[1] ?? "");
	return found;
}

interface Word {
	text: string;
	glob: boolean;
}

/** One simple command: its words, where its output is redirected, whether its input is piped in. */
interface Segment {
	words: Word[];
	writes: string[];
	piped: boolean;
}

function segments(line: string): Segment[] {
	const entries = parse(line, expandVariable);
	const result: Segment[] = [];
	let current: Segment = { words: [], writes: [], piped: false };
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		if (typeof entry === "string") {
			current.words.push({ text: entry, glob: false });
			continue;
		}
		if ("comment" in entry) break;
		if (entry.op === "glob") {
			current.words.push({ text: entry.pattern, glob: true });
			continue;
		}
		// The op set at runtime is wider than the declared type ("&>", ">|"); compare as strings.
		const op: string = entry.op;
		if (op.startsWith(">") || op === "&>") {
			const target = entries[i + 1];
			i++;
			// 2>&1 points at another descriptor, not a file.
			if (typeof target === "string" && !/^\d+$/.test(target)) current.writes.push(target);
			continue;
		}
		if (op === "<") {
			i++;
			continue;
		}
		result.push(current);
		current = { words: [], writes: [], piped: op === "|" || op === "|&" };
	}
	result.push(current);
	return result.filter((segment) => segment.words.length > 0 || segment.writes.length > 0);
}

/** Known variables stay readable paths; anything else is marked as unknown. */
function expandVariable(key: string): string {
	if (key === "HOME") return HOME;
	if (key === "TMPDIR") return tmpdir();
	if (key === "USER") return userInfo().username;
	return `${DYNAMIC}${key}`;
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const INTERPRETERS = new Set(["python", "python3", "node", "ruby", "perl", "php"]);
// Commands that only run the command after them.
const WRAPPERS = new Set(["env", "nohup", "time", "command", "exec", "nice", "caffeinate", "xargs", "timeout"]);
const WRITERS = new Set(["tee", "cp", "mv", "rm", "ln", "install", "truncate", "touch", "chmod", "chown", "chgrp", "rsync"]);
// Commands whose output carries file contents to the model.
const READERS = new Set(["cat", "head", "tail", "less", "more", "base64", "xxd", "od", "strings", "grep", "rg", "cp", "scp", "rsync", "tar", "zip"]);

function segmentRisk(segment: Segment, cwd: string, base: string | undefined, depth: number): string | undefined {
	for (const target of segment.writes) {
		if (/^\/dev\/(r?disk|sd)/.test(target)) return "会直接写磁盘设备";
		const risk = writeRisk(target, cwd);
		if (risk) return risk;
	}
	const words = commandWords(segment.words);
	const first = words[0];
	if (!first) return undefined;
	const name = posix.basename(first.text);
	const args = words.slice(1);
	if (name === "sudo" || name === "doas" || name === "su") return "要用管理员权限运行";

	if (SHELLS.has(name) || INTERPRETERS.has(name)) {
		const flag = args.findIndex((arg) => arg.text === "-c" || arg.text === "-e");
		const inner = flag >= 0 ? args[flag + 1] : undefined;
		if (inner && SHELLS.has(name)) {
			if (inner.text.includes(DYNAMIC)) return "要执行的内容来自变量，看不出会做什么";
			return scriptRisk(inner.text, cwd, depth + 1);
		}
		const fromStdin = args.every((arg) => arg.text.startsWith("-"));
		if (segment.piped && flag < 0 && fromStdin) return "会把前面拿到的内容直接当程序执行";
	}
	if (name === "eval") {
		const inner = args.map((arg) => arg.text).join(" ");
		if (inner.includes(DYNAMIC)) return "要执行的内容来自变量，看不出会做什么";
		return scriptRisk(inner, cwd, depth + 1);
	}

	const named = namedRisk(name, args, base);
	if (named) return named;
	if (READERS.has(name)) {
		for (const arg of operands(args)) {
			const risk = readRisk(arg.text, cwd);
			if (risk) return risk;
		}
	}
	if (WRITERS.has(name) || ((name === "sed" || name === "perl") && args.some((arg) => /^-[a-zA-Z]*i/.test(arg.text)))) {
		for (const arg of operands(args)) {
			const risk = writeRisk(arg.text, cwd);
			if (risk) return risk;
		}
	}
	return undefined;
}

/** The words from the real command on: leading VAR=value assignments and wrappers like env or xargs are skipped. */
function commandWords(words: Word[]): Word[] {
	let i = 0;
	while (i < words.length) {
		const text = words[i]?.text ?? "";
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(text)) {
			i++;
			continue;
		}
		if (!WRAPPERS.has(posix.basename(text))) break;
		i++;
		// The wrapper's own options and assignments; a bare number is timeout's duration.
		while (i < words.length && /^(-|[A-Za-z_][A-Za-z0-9_]*=|\d+[smhd]?$)/.test(words[i]?.text ?? "")) i++;
	}
	return words.slice(i);
}

/** Rules for one command by name. */
function namedRisk(name: string, args: Word[], base: string | undefined): string | undefined {
	const has = (...flags: string[]) => args.some((arg) => flags.includes(arg.text));
	const broad = (word: Word) => broadWord(word, base);
	switch (name) {
		case "rm": {
			if (has("--no-preserve-root")) return "会删掉整个系统";
			const recursive = args.some((arg) => arg.text === "--recursive" || /^-[a-zA-Z]*[rR]/.test(arg.text));
			const target = operands(args).find(broad);
			return recursive && target ? `会把 ${shown(target)} 整个删掉` : undefined;
		}
		case "chmod":
		case "chown":
		case "chgrp": {
			const recursive = args.some((arg) => /^-[a-zA-Z]*R/.test(arg.text));
			const target = operands(args).find(broad);
			return recursive && target ? `会改掉 ${shown(target)} 下所有文件的权限` : undefined;
		}
		case "mv": {
			const sources = operands(args).slice(0, -1);
			const target = sources.find(broad);
			return target ? `会把 ${shown(target)} 整个搬走` : undefined;
		}
		case "find": {
			const deletes = has("-delete") || args.some((arg, i) => (arg.text === "-exec" || arg.text === "-execdir") && args[i + 1]?.text === "rm");
			if (!deletes) return undefined;
			const end = args.findIndex((arg) => /^[-(!]/.test(arg.text));
			const starts = args.slice(0, end < 0 ? args.length : end);
			// With no start path find searches ".".
			const target = (starts.length === 0 ? [{ text: ".", glob: false }] : starts).find(broad);
			return target ? `会在 ${shown(target)} 里批量删除文件` : undefined;
		}
		case "dd":
			return args.some((arg) => /^of=\/dev\//.test(arg.text)) ? "会直接写磁盘设备" : undefined;
		case "diskutil": {
			const verb = args[0]?.text.toLowerCase() ?? "";
			const erase = ["erasedisk", "erasevolume", "partitiondisk", "zerodisk", "randomdisk", "secureerase", "reformat"];
			return erase.includes(verb) || (verb === "apfs" && /^delete/i.test(args[1]?.text ?? "")) ? "会抹掉或重新分区磁盘" : undefined;
		}
		case "shutdown":
		case "reboot":
		case "halt":
		case "poweroff":
			return "会关机或重启";
		case "csrutil":
			return has("disable") ? "会关掉系统的完整性保护" : undefined;
		case "spctl":
			return has("--master-disable", "--global-disable") ? "会关掉系统的安全保护" : undefined;
		case "security":
			return /^(find|dump)-/.test(args[0]?.text ?? "") ? "会读出钥匙串里保存的密码" : undefined;
		case "crontab":
			return has("-r") ? "会清空所有定时任务" : undefined;
		case "kill":
			return args.at(-1)?.text === "-1" ? "会结束所有进程" : undefined;
		case "git":
			return gitRisk(args);
		case "docker":
			return (args[0]?.text === "system" || args[0]?.text === "volume") && args[1]?.text === "prune" ? "会清掉 Docker 的数据" : undefined;
		case "kubectl":
			return args[0]?.text === "delete" ? "会删除集群里的资源" : undefined;
		default:
			if (name.startsWith("mkfs") || name.startsWith("newfs")) return "会格式化磁盘";
			return undefined;
	}
}

function gitRisk(args: Word[]): string | undefined {
	let i = 0;
	// Global options before the subcommand; -C and -c take a value.
	while (i < args.length && args[i]?.text.startsWith("-")) i += args[i]?.text === "-C" || args[i]?.text === "-c" ? 2 : 1;
	const sub = args[i]?.text;
	const rest = args.slice(i + 1).map((arg) => arg.text);
	const has = (...flags: string[]) => rest.some((arg) => flags.includes(arg));
	switch (sub) {
		case "push":
			return has("-f", "--force") || rest.some((arg) => /^\+/.test(arg)) ? "会强制覆盖远端的提交历史" : undefined;
		case "reset":
			return has("--hard") ? "会丢掉还没提交的改动" : undefined;
		case "clean": {
			const force = rest.some((arg) => arg === "--force" || /^-[a-zA-Z]*f/.test(arg));
			const dryRun = rest.some((arg) => arg === "--dry-run" || /^-[a-zA-Z]*n/.test(arg));
			return force && !dryRun ? "会删掉没被 git 记录的文件" : undefined;
		}
		case "checkout":
			return has(".") ? "会丢掉还没提交的改动" : undefined;
		case "restore":
			return has(".") && !(has("--staged", "-S") && !has("--worktree", "-W")) ? "会丢掉还没提交的改动" : undefined;
		case "branch":
			return has("-D") ? "会强制删除分支" : undefined;
		case "stash":
			return rest[0] === "clear" ? "会清空所有暂存的改动" : undefined;
		default:
			return undefined;
	}
}

/** Arguments that are not options; everything after "--" counts. */
function operands(args: Word[]): Word[] {
	const end = args.findIndex((arg) => arg.text === "--");
	const before = (end < 0 ? args : args.slice(0, end)).filter((arg) => !arg.text.startsWith("-") || arg.glob);
	return end < 0 ? before : [...before, ...args.slice(end + 1)];
}

/**
 * Whether a path names far more than one project: root, home, system or top-level folders, or something unknown.
 * Relative paths resolve against `base`; with no known base, only ".", ".." and "../…" count.
 */
function broadWord(word: Word, base: string | undefined): boolean {
	if (word.text.includes(DYNAMIC)) return true;
	if (!word.glob) return broadPath(word.text, base);
	// A glob is broad when it takes everything in a broad folder: "*", "~/*", "/Users/*", not "src/*.js".
	const slash = word.text.lastIndexOf("/");
	const name = word.text.slice(slash + 1);
	const dir = slash < 0 ? "." : word.text.slice(0, slash + 1);
	return /^[.*]*\*[.*]*$/.test(name) && broadPath(dir, base);
}

function broadPath(raw: string, base: string | undefined): boolean {
	let expanded = raw === "~" || raw.startsWith("~/") ? HOME + raw.slice(1) : raw;
	if (!expanded.startsWith("/")) {
		const relative = posix.normalize(expanded);
		if (base === undefined) return relative === "." || relative === ".." || relative.startsWith("../");
		expanded = posix.resolve(base, relative);
	}
	const path = posix.normalize(expanded).replace(/\/+$/, "") || "/";
	if (path.split("/").length <= 2) return true;
	if (BROAD_HOME_DIRS.includes(path)) return true;
	return SYSTEM_DIRS.some((dir) => inside(path, dir)) && !inside(path, "/usr/local");
}

function inside(path: string, dir: string): boolean {
	return path === dir || path.startsWith(`${dir}/`);
}

function shown(word: Word): string {
	if (word.text.includes(DYNAMIC)) return "一个变量指向的目录";
	if (word.text === "." || word.text === "*" || word.text === "./*") return "当前目录";
	return word.text.startsWith(HOME) ? `~${word.text.slice(HOME.length)}` : word.text;
}
