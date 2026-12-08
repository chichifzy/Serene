// 设置 > Skill: the skills in DATA_DIR/skills, where Pi finds them (agentDir/skills). A skill is a folder with a
// SKILL.md; the page can write a new one or unpack a zip. Pi only sees changes after the session reloads.
// Pi also loads ~/.agents/skills, the Agent Skills location other apps install into, and the preset skills that ship
// with Serene (skills/ in the project); the page lists both read-only.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { loadSkillsFromDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { shortPath } from "./changes.ts";
import { DATA_DIR } from "./config.ts";

const run = promisify(execFile);

export const SKILLS_DIR = join(DATA_DIR, "skills");
/** Where apps following the Agent Skills spec install skills for every agent; Pi loads it after SKILLS_DIR. */
export const SHARED_SKILLS_DIR = join(homedir(), ".agents", "skills");
/** Skills that come with Serene; Pi loads them last, so one of the same name in either folder above wins. */
export const PRESET_SKILLS_DIR = join(import.meta.dirname, "..", "skills");
const MAX_NAME = 64;
const MAX_DESCRIPTION = 1024;
const MAX_BODY = 200_000;
const MAX_ZIP_BYTES = 50 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 200 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 5000;

/**
 * One skill as the settings page shows it. `folder` is its directory under SKILLS_DIR, used to remove it;
 * a shared skill belongs to another app and a preset one to Serene, so they have no folder and only show where they live.
 */
export interface SkillView {
	name: string;
	description: string;
	folder: string;
	shared: boolean;
	preset: boolean;
	location: string;
	/** "serene" when 如心 wrote it herself; only those she may change or delete with her tools. */
	by?: "serene";
}

/** What unpacking a zip did, one entry per skill found in it. */
export interface InstallResult {
	installed: string[];
	skipped: { name: string; reason: string }[];
}

/** The skills Pi will load: 如心's own first, then shared ones, then preset ones, each whose name is not taken yet (Pi keeps the first). */
export function listSkills(): SkillView[] {
	const own = ownSkills();
	const names = new Set(own.map((skill) => skill.name));
	const others = (dir: string, preset: boolean): SkillView[] => {
		const found: SkillView[] = [];
		for (const skill of loadSkillsFromDir({ dir, source: "user" }).skills) {
			if (names.has(skill.name)) continue;
			names.add(skill.name);
			found.push({ name: skill.name, description: skill.description, folder: "", shared: !preset, preset, location: shortPath(skill.baseDir) });
		}
		return found.sort((a, b) => a.name.localeCompare(b.name));
	};
	const shared = others(SHARED_SKILLS_DIR, false);
	return [...own, ...shared, ...others(PRESET_SKILLS_DIR, true)];
}

/** The skills in SKILLS_DIR, the ones the page may remove, sorted by name. */
function ownSkills(): SkillView[] {
	const { skills } = loadSkillsFromDir({ dir: SKILLS_DIR, source: "user" });
	return skills
		.map((skill): SkillView => ({
			name: skill.name,
			description: skill.description,
			folder: topFolder(skill.baseDir),
			shared: false,
			preset: false,
			location: shortPath(skill.baseDir),
			...(madeBySerene(skill.filePath) ? { by: "serene" as const } : {}),
		}))
		.filter((skill) => skill.folder !== "")
		.sort((a, b) => a.name.localeCompare(b.name));
}

/** The directory directly under SKILLS_DIR that holds `path`; "" for a file lying in SKILLS_DIR itself. */
function topFolder(path: string): string {
	const rel = relative(SKILLS_DIR, path);
	if (!rel || rel.startsWith("..")) return "";
	return rel.split(sep)[0] ?? "";
}

/** Why a name breaks the Agent Skills rules (lowercase a-z, 0-9 and single hyphens, at most 64), or undefined. */
export function nameProblem(name: string): string | undefined {
	if (!name) return "名字还空着";
	if (name.length > MAX_NAME) return `名字最多 ${MAX_NAME} 个字符`;
	if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) return "名字只能用小写字母、数字和单个连字符，比如 pdf-tools";
	return undefined;
}

/** Writes SKILL.md of a new skill. Trust boundary: every field comes from the page. */
export function createSkill(name: string, description: string, body: string, by?: "serene"): void {
	const problem = nameProblem(name);
	if (problem) throw new Error(problem);
	const about = description.trim();
	if (!about) throw new Error("写一句它是做什么的、什么时候用，如心靠这句话判断要不要用它");
	if (about.length > MAX_DESCRIPTION) throw new Error(`说明最多 ${MAX_DESCRIPTION} 个字符`);
	if (body.length > MAX_BODY) throw new Error("内容太长了");
	const folder = join(SKILLS_DIR, name);
	if (existsSync(folder) || listSkills().some((skill) => skill.name === name)) throw new Error(`已经有叫 ${name} 的技能了`);
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "SKILL.md"), skillText(name, about, body, by));
}

/**
 * SKILL.md as the page and 如心 write it. A JSON string is a valid YAML scalar, so quotes and colons in the
 * description stay as they are. Her own skills carry metadata.created-by, the field the Agent Skills spec leaves for this.
 */
function skillText(name: string, about: string, body: string, by?: "serene"): string {
	const mark = by ? `metadata:\n  created-by: ${by}\n` : "";
	return `---\nname: ${name}\ndescription: ${JSON.stringify(about.replace(/\s*\n\s*/g, " "))}\n${mark}---\n\n${body.trim()}\n`;
}

/** Whether the SKILL.md at `path` says 如心 wrote it. */
function madeBySerene(path: string): boolean {
	try {
		const { frontmatter } = parseFrontmatter<{ metadata?: { "created-by"?: unknown } }>(readFileSync(path, "utf8"));
		return frontmatter.metadata?.["created-by"] === "serene";
	} catch {
		return false;
	}
}

/** Deletes one skill folder. Trust boundary: the folder name comes from the page, so it must be one listed. */
export function removeSkill(folder: string): void {
	// Only her own: shared skills belong to other apps, preset ones to Serene.
	if (!folder || !ownSkills().some((skill) => skill.folder === folder)) throw new Error("没有这个技能");
	const path = resolve(SKILLS_DIR, folder);
	if (dirname(path) !== resolve(SKILLS_DIR)) throw new Error("没有这个技能");
	rmSync(path, { recursive: true, force: true });
}

/** What one of her own skills says now: its description and the body of its SKILL.md. */
export function readSkill(folder: string): { description: string; body: string } {
	const skill = ownSkillByFolder(folder);
	const raw = readFileSync(join(SKILLS_DIR, folder, "SKILL.md"), "utf8");
	// The frontmatter is what the page wrote; the body is everything after it.
	return { description: skill.description, body: parseFrontmatter(raw).body.trim() };
}

/** Rewrites an existing skill's description and body; the name stays, it is what the folder says. */
export function updateSkill(folder: string, description: string, body: string): void {
	const skill = ownSkillByFolder(folder);
	const about = description.trim();
	if (!about) throw new Error("写一句它是做什么的、什么时候用，如心靠这句话判断要不要用它");
	if (about.length > MAX_DESCRIPTION) throw new Error(`说明最多 ${MAX_DESCRIPTION} 个字符`);
	if (body.length > MAX_BODY) throw new Error("内容太长了");
	// Editing in 设置 keeps the note that 如心 wrote it, like agents do.
	writeFileSync(join(SKILLS_DIR, folder, "SKILL.md"), skillText(skill.name, about, body, skill.by));
}

/**
 * A skill in SKILLS_DIR by name, made in 设置 > Skill, uploaded there or written by 如心: the ones her update_skill
 * may change. Shared skills belong to other apps and preset ones ship with Serene, so they stay as they are.
 */
export function editableSkill(name: string): SkillView {
	const skill = ownSkills().find((item) => item.name === name.trim());
	if (skill) return skill;
	const other = listSkills().find((item) => item.name === name.trim());
	if (other?.shared) throw new Error(`${name} 是其他软件装的技能（在 ${other.location}），改不了，要改请去装它的软件里改`);
	if (other?.preset) throw new Error(`${name} 是如心预置的技能，改不了；要换一套做法，可以用 create_skill 写一个同名的替换它`);
	throw new Error(`没有叫 ${name} 的技能`);
}

/** One of 如心's own skills by name, the only ones her tools may delete. */
export function sereneSkill(name: string): SkillView {
	const skill = ownSkills().find((item) => item.name === name.trim());
	if (!skill) {
		const other = listSkills().some((item) => item.name === name.trim());
		throw new Error(other ? `${name} 不是你自己写的技能，你只能删自己写的；要删它请对方去 设置 > Skill 里删` : `没有叫 ${name} 的技能`);
	}
	if (skill.by !== "serene") throw new Error(`${name} 是对方自己建或者装的技能，你只能删自己写的；要删它请对方去 设置 > Skill 里删`);
	return skill;
}

/** Where a skill's SKILL.md is, for her to read it right after writing. */
export function skillFile(folder: string): string {
	return join(SKILLS_DIR, folder, "SKILL.md");
}

/** One of her own skills by its folder under SKILLS_DIR; shared and preset ones are not hers to edit. */
function ownSkillByFolder(folder: string): SkillView {
	if (!folder || dirname(resolve(SKILLS_DIR, folder)) !== resolve(SKILLS_DIR)) throw new Error("没有这个技能");
	const found = ownSkills().find((skill) => skill.folder === folder);
	if (!found) throw new Error("没有这个技能");
	return found;
}

/**
 * Unpacks a zip into SKILLS_DIR: every folder in it with a SKILL.md becomes a skill named after its frontmatter
 * (or its folder; a SKILL.md at the zip's root takes the zip's name). Skills whose name is taken are skipped.
 * Trust boundary: the zip is from anywhere, so paths leaving the archive, links and huge contents are refused
 * before anything is unpacked, and unpacking happens in a scratch folder first.
 */
export async function installZip(zipPath: string): Promise<InstallResult> {
	if (extname(zipPath).toLowerCase() !== ".zip") throw new Error("要选一个 .zip 文件");
	if (statSync(zipPath).size > MAX_ZIP_BYTES) throw new Error("压缩包超过 50MB 了");
	await checkZip(zipPath);

	mkdirSync(SKILLS_DIR, { recursive: true });
	const scratch = mkdtempSync(join(DATA_DIR, ".skill-unpack-"));
	try {
		await run("unzip", ["-qq", "-o", zipPath, "-d", scratch, "-x", "__MACOSX/*"]);
		const { skills } = loadSkillsFromDir({ dir: scratch, source: "user" });
		if (skills.length === 0) throw new Error("压缩包里没找到 SKILL.md，或者 SKILL.md 开头缺了 description");
		const listed = listSkills();
		const taken = new Set(listed.map((skill) => skill.name));
		const sharedNames = new Set(listed.filter((skill) => skill.shared).map((skill) => skill.name));
		const result: InstallResult = { installed: [], skipped: [] };
		// A folder holding a skill moves as a whole; nested skills inside it move along with it.
		const moved: string[] = [];
		for (const skill of skills) {
			if (moved.some((dir) => skill.baseDir.startsWith(dir + sep))) continue;
			const name = skill.baseDir === scratch ? rootName(skill.filePath, zipPath) : skill.name;
			const problem = nameProblem(name);
			if (problem) {
				result.skipped.push({ name, reason: problem });
				continue;
			}
			if (taken.has(name) || existsSync(join(SKILLS_DIR, name))) {
				const reason = sharedNames.has(name) ? "其他软件已经装了同名的技能" : "已经有同名的技能了，先移除旧的再传";
				result.skipped.push({ name, reason });
				continue;
			}
			if (skill.baseDir === scratch) {
				// The zip itself is the skill folder: everything in it goes along.
				renameSync(scratch, join(SKILLS_DIR, name));
				mkdirSync(scratch);
			} else {
				renameSync(skill.baseDir, join(SKILLS_DIR, name));
			}
			moved.push(skill.baseDir);
			taken.add(name);
			result.installed.push(name);
		}
		return result;
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

/** The name of a skill whose SKILL.md sits at the zip's root: its frontmatter name, else the zip's file name. */
function rootName(filePath: string, zipPath: string): string {
	try {
		const { frontmatter } = parseFrontmatter<{ name?: unknown }>(readFileSync(filePath, "utf8"));
		if (typeof frontmatter.name === "string" && frontmatter.name.trim()) return frontmatter.name.trim();
	} catch {
		// Falls back to the file name below.
	}
	return basename(zipPath, extname(zipPath)).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

/** Refuses archives with links, absolute or escaping paths, too many entries or too much content. */
/** Size caps for checkZip; a skill zip is small, a backup of 如心's records can be much larger. */
export interface ZipLimits {
	entries: number;
	unpackedBytes: number;
}

/** Refuses a zip that would write outside the folder it is unpacked into, holds links, or unpacks too big. */
export async function checkZip(zipPath: string, limits: ZipLimits = { entries: MAX_ZIP_ENTRIES, unpackedBytes: MAX_UNPACKED_BYTES }): Promise<void> {
	let listing: string;
	try {
		// Long listing: the first column holds the permissions, an "l" there is a symbolic link.
		listing = (await run("unzip", ["-Z", zipPath], { maxBuffer: 32 * 1024 * 1024 })).stdout;
	} catch {
		throw new Error("这个文件打不开，可能不是 zip 或者已经损坏");
	}
	const names = (await run("unzip", ["-Z1", zipPath], { maxBuffer: 32 * 1024 * 1024 })).stdout.split("\n").filter(Boolean);
	if (names.length > limits.entries) throw new Error("压缩包里的文件太多了");
	for (const name of names) {
		const parts = name.split(/[\\/]/);
		if (name.startsWith("/") || /^[a-zA-Z]:/.test(name) || parts.includes("..")) throw new Error("压缩包里有指向外面的路径，不安全，没有解压");
	}
	if (listing.split("\n").some((line) => line.startsWith("l"))) throw new Error("压缩包里有快捷方式（符号链接），不安全，没有解压");
	const total = /(\d+) bytes uncompressed/.exec(listing);
	if (total && Number(total[1]) > limits.unpackedBytes) throw new Error(`解压后超过 ${Math.round(limits.unpackedBytes / 1024 / 1024)}MB 了`);
}

/** The name a skill reading shows in the chat: frontmatter name of the SKILL.md at `path`, else its folder. */
export function skillNameAt(path: string): string {
	try {
		const { frontmatter } = parseFrontmatter<{ name?: unknown }>(readFileSync(path, "utf8"));
		if (typeof frontmatter.name === "string" && frontmatter.name.trim()) return frontmatter.name.trim();
	} catch {
		// Removed since, or not readable: the folder name still says which one it was.
	}
	return basename(dirname(path));
}
