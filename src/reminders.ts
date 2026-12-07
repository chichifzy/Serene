// 如心's reminders: what she or the user asked her to remember to do, and when. A tick every minute fires the ones
// that are due; the text goes to 如心 the way a finished task does, so she speaks first and the user only sees her
// bring it up. Kept in DATA_DIR/reminders.json.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { DATA_DIR } from "./config.ts";

const REMINDERS_FILE = join(DATA_DIR, "reminders.json");
/** How often due reminders are checked; a minute is the finest a reminder can time itself anyway. */
const TICK_MS = 20_000;
/** The tick is late, not exact; a reminder counts as due within this window past its time. */
const GRACE_MS = 90_000;
/** 如心 writes the steps out in full, so this is generous; past it, saving fails instead of cutting the text. */
const MAX_TEXT = 2000;
/** How many minutes a one-off reminder that fired stays listed, so the page can still show it briefly. */
const KEEP_FIRED_MS = 5 * 60 * 1000;

/** How a reminder repeats: once, or every day, week or month at a time of day. */
export type Repeat = "once" | "daily" | "weekly" | "monthly";

/** One reminder as the file keeps it. Times are epoch ms; weekly is a set of weekdays 0-6, monthly a day 1-28. */
export interface Reminder {
	id: string;
	/** What to do when it fires; 如心 reads this and says it in her own words. */
	text: string;
	repeat: Repeat;
	/** Next time it fires; set by the file's writer and moved on every fire. */
	at: number;
	/** For weekly: the days it fires on, 0 (Sunday) to 6, sorted, at least one. */
	weekdays?: number[];
	/** For monthly: 1 to 28 (months without day 29+ would skip). */
	monthDay?: number;
	/** The time of day it fires at, minutes since midnight; kept for the page and the next occurrence. */
	hour: number;
	minute: number;
	/** Off reminders stay listed but never fire; the page and 如心 can flip it. */
	on: boolean;
	/** Who made it: 如心 from the chat, or the user in 设置 > 提醒. */
	by: "serene" | "user";
	/** When a one-off fired; it is as good as deleted, kept only so the page can say it happened. */
	firedAt?: number;
}

/** Every reminder, in the file's order. */
interface ReminderFile {
	version: 1;
	next: number;
	reminders: Reminder[];
}

/**
 * What fires a reminder: hand its text to 如心, starting a turn of hers when she is idle. `missed` is set when it
 * fires late (the app was closed or the Mac asleep at its time), saying when it was due and how late it is.
 */
export interface ReminderEvents {
	fire(text: string, reminder: Reminder, missed?: string): void;
}

/**
 * Key in the details of the message that hands 如心 a missed reminder; its value says which one and how late, so the
 * approval gate can ask the user whether it is still wanted before she acts on it.
 */
export const MISSED_REMINDER = "missedReminder";

/** The missed reminder a session message handed 如心, as the approval asks about it; undefined for any other message. */
export function missedReminderOf(message: unknown): string | undefined {
	const value = message as { role?: unknown; details?: Record<string, unknown> } | undefined;
	const missed = value?.role === "custom" ? value.details?.[MISSED_REMINDER] : undefined;
	return typeof missed === "string" && missed ? missed : undefined;
}

/** The tick's own view of who fires; the server sets it to whoever runs now. */
let firer: ((text: string, reminder: Reminder, missed?: string) => void) | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
let file: ReminderFile | undefined;

/** Starts checking; called once the companion exists, so a firing finds someone to talk to. */
export function startReminders(events: ReminderEvents): void {
	firer = events.fire;
	if (timer) clearInterval(timer);
	// The first check runs right away: a reminder due while the app was closed fires late, on startup.
	timer = setInterval(() => void tick(events), TICK_MS);
	void tick(events);
}

export function stopReminders(): void {
	if (timer) clearInterval(timer);
	timer = undefined;
	firer = undefined;
}

/** All reminders as the settings page shows them, soonest first. */
export function listReminders(): Reminder[] {
	return reminders().slice().sort((a, b) => a.at - b.at);
}

/** All reminders that are still live: on, and not a one-off that already fired. */
function liveReminders(): Reminder[] {
	return reminders().filter((item) => item.on && item.firedAt === undefined);
}

// ---- the file ----

function reminders(): Reminder[] {
	if (file === undefined) file = load();
	return file.reminders;
}

function load(): ReminderFile {
	try {
		if (existsSync(REMINDERS_FILE)) {
			const raw = JSON.parse(readFileSync(REMINDERS_FILE, "utf8")) as ReminderFile;
			if (raw && Array.isArray(raw.reminders)) {
				return { version: 1, next: raw.next ?? 1, reminders: raw.reminders.map(cleanReminder).filter(Boolean) as Reminder[] };
			}
		}
	} catch {
		// A file the user may have edited by hand: start over rather than crash.
	}
	return { version: 1, next: 1, reminders: [] };
}

function save(): void {
	if (file === undefined) return;
	mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
	const temp = `${REMINDERS_FILE}.tmp`;
	writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
	renameSync(temp, REMINDERS_FILE);
	chmodSync(REMINDERS_FILE, 0o600);
}

/** One entry from the file, checked; undefined when it is not a reminder anyone wrote. */
function cleanReminder(raw: unknown): Reminder | undefined {
	const value = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
	const text = typeof value.text === "string" ? value.text.trim().slice(0, MAX_TEXT) : "";
	const repeat = value.repeat === "daily" || value.repeat === "weekly" || value.repeat === "monthly" ? value.repeat : "once";
	const at = typeof value.at === "number" && Number.isFinite(value.at) && value.at > 0 ? value.at : undefined;
	if (!text || at === undefined) return undefined;
	const hour = clamp(Number(value.hour), 0, 23, 9);
	const minute = clamp(Number(value.minute), 0, 59, 0);
	return {
		id: typeof value.id === "string" && value.id ? value.id : newId(),
		text,
		repeat,
		at,
		weekdays: repeat === "weekly" ? (weekdaysOf(value.weekdays ?? value.weekday) ?? [1]) : undefined,
		monthDay: repeat === "monthly" ? clamp(Number(value.monthDay), 1, 28, 1) : undefined,
		hour,
		minute,
		on: value.on !== false,
		by: value.by === "user" ? "user" : "serene",
		firedAt: typeof value.firedAt === "number" ? value.firedAt : undefined,
	};
}

/**
 * The weekdays a weekly reminder fires on, from a list (or the single `weekday` older files kept): whole numbers
 * 0-6, each once, sorted. Undefined when none is left, so the caller decides whether that is an error.
 */
function weekdaysOf(value: unknown): number[] | undefined {
	const list = Array.isArray(value) ? value : [value];
	const days = [...new Set(list.filter((day): day is number => Number.isInteger(day) && day >= 0 && day <= 6))].sort((a, b) => a - b);
	return days.length ? days : undefined;
}

function newId(): string {
	return randomBytes(6).toString("hex");
}

function clamp(value: unknown, low: number, high: number, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.min(high, Math.max(low, Math.round(value))) : fallback;
}

// ---- when a reminder fires ----

/**
 * Fires every reminder whose time came, however long ago; a firing one moves to its next occurrence or, one-off,
 * marks done. Past the grace window it fires as missed: a repeating one that missed several times fires once.
 */
async function tick(events: ReminderEvents): Promise<void> {
	const now = Date.now();
	let fired = false;
	for (const reminder of liveReminders()) {
		if (now < reminder.at) continue;
		const missed = now - reminder.at > GRACE_MS ? missedText(reminder.at, now) : undefined;
		events.fire(firingText(reminder, missed), reminder, missed);
		moveOn(reminder, now);
		fired = true;
	}
	// One-offs that fired a while ago leave the file for good.
	const kept = reminders().filter((item) => item.firedAt === undefined || now - item.firedAt < KEEP_FIRED_MS);
	if (kept.length !== reminders().length) {
		file!.reminders = kept;
		fired = true;
	}
	if (fired) save();
}

/** When a late reminder was due and how late it is: "原定 12/5 08:00，晚了 2 天". */
function missedText(due: number, now: number): string {
	const time = new Date(due).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
	const minutes = Math.round((now - due) / 60_000);
	const lag = minutes < 60 ? `${minutes} 分钟` : minutes < 48 * 60 ? `${Math.round(minutes / 60)} 小时` : `${Math.round(minutes / 1440)} 天`;
	return `原定 ${time}，晚了 ${lag}`;
}

/** Moves a fired reminder to its next occurrence, or marks a one-off as fired. */
function moveOn(reminder: Reminder, now: number): void {
	if (reminder.repeat === "once") {
		reminder.firedAt = now;
		return;
	}
	reminder.at = nextAfter(reminder, Math.max(now, reminder.at));
}

/** What 如心 reads when a reminder fires; a missed one says so and how its actions wait for the user. */
function firingText(reminder: Reminder, missed?: string): string {
	const note =
		reminder.repeat === "once"
			? "这是一次性提醒，做完这件事后记得用 delete_reminder 把它删掉。"
			: "这是循环提醒，不用删，做完说一声就行。";
	if (missed) {
		const kind = reminder.repeat === "once" ? "" : `${repeatWord(reminder.repeat)}的`;
		return (
			`（补发）你之前定的${kind}提醒没能按时提醒，${missed}：${reminder.text}\n` +
			"先跟对方说一声这是迟到的提醒。只是提醒对方的话，直接说就行；要动手做事（跑命令、看或改文件、派代理、用工具），" +
			"系统会先弹出确认问对方还要不要做，对方同意了再接着做；拒绝了就别做了，也别换个办法再试，应一声就好。\n" +
			note
		);
	}
	const when = reminder.repeat === "once" ? "定时到了" : `${repeatWord(reminder.repeat)}的定时到了`;
	return `（${when}）你之前定的提醒：${reminder.text}\n${note}`;
}

/** The next time at or after `from` a repeating reminder fires. */
function nextAfter(reminder: Reminder, from: number): number {
	const date = new Date(from);
	date.setHours(reminder.hour, reminder.minute, 0, 0);
	if (reminder.repeat === "weekly") {
		// Walk forward a day at a time: within eight days one of its weekdays comes round after `from`.
		const days = reminder.weekdays?.length ? reminder.weekdays : [1];
		for (let i = 0; i < 8; i++) {
			if (days.includes(date.getDay()) && date.getTime() > from) return date.getTime();
			date.setDate(date.getDate() + 1);
			date.setHours(reminder.hour, reminder.minute, 0, 0);
		}
	}
	// The first candidate must already be on the right day: its day this month.
	if (reminder.repeat === "monthly") date.setDate(reminder.monthDay!);
	const step = (): Date => {
		if (reminder.repeat === "daily") return new Date(date.getTime() + 24 * 60 * 60 * 1000);
		const next = new Date(date);
		next.setMonth(next.getMonth() + 1, reminder.monthDay!);
		next.setHours(reminder.hour, reminder.minute, 0, 0);
		return next;
	};
	// The time of day may already have passed today; step until it is in the future.
	while (date.getTime() <= from) {
		const stepped = step();
		date.setTime(stepped.getTime());
	}
	return date.getTime();
}

// ---- what the page and 如心 write ----

/** Adds a reminder and returns it; a repeating one computes its first occurrence from its time of day. */
export function addReminder(input: Omit<Reminder, "id">): Reminder {
	const text = checkedText(input.text);
	checkWeekdays(input);
	// A repeating one's `at` is computed below; a one-off needs it handed over, in the future.
	const at = input.repeat === "once" ? input.at : Date.now() + 60_000;
	const reminder = cleanReminder({ ...input, text, at, id: newId() });
	if (!reminder) throw new Error("提醒的时间不对");
	if (reminder.repeat === "once" && reminder.at <= Date.now()) throw new Error("这个时间已经过了");
	if (reminder.repeat !== "once") {
		// A repeating one starts from its next occurrence, today if the time is still ahead.
		reminder.at = nextAfter(reminder, Date.now() - 60_000);
	}
	reminders().push(reminder);
	save();
	return reminder;
}

/** Rewrites one reminder; the same rules as adding, the id stays. */
export function updateReminder(id: string, input: Omit<Reminder, "id" | "by">): Reminder {
	const reminder = reminders().find((item) => item.id === id);
	if (!reminder) throw new Error("没有这个提醒");
	const text = checkedText(input.text);
	checkWeekdays(input);
	const at = input.repeat === "once" ? input.at : Date.now() + 60_000;
	const next = cleanReminder({ ...input, text, at, id, by: reminder.by });
	if (!next) throw new Error("提醒的时间不对");
	if (next.repeat === "once" && next.at <= Date.now()) throw new Error("这个时间已经过了");
	if (next.repeat !== "once") next.at = nextAfter(next, Date.now() - 60_000);
	// Assigned whole, so a field the new schedule does not use (weekdays, monthDay) is cleared, not kept from before.
	Object.assign(reminder, next);
	save();
	return reminder;
}

/** The text a reminder is saved with: trimmed, not empty, and whole; too long is an error, never a silent cut. */
function checkedText(value: string): string {
	const text = value.trim();
	if (!text) throw new Error("提醒的内容是空的");
	if (text.length > MAX_TEXT) throw new Error(`提醒的内容太长了（${text.length} 字），请压缩到 ${MAX_TEXT} 字以内再定`);
	return text;
}

/** A weekly reminder has to fire on at least one day; saying none is an error, never a silent Monday. */
function checkWeekdays(input: { repeat: Repeat; weekdays?: unknown }): void {
	if (input.repeat === "weekly" && !weekdaysOf(input.weekdays)) throw new Error("每周的提醒至少要选一天");
}

/** Deletes one; gone is gone, no second chance. */
export function deleteReminder(id: string): void {
	const before = reminders().length;
	file!.reminders = reminders().filter((item) => item.id !== id);
	if (reminders().length === before) throw new Error("没有这个提醒");
	save();
}

/** Turns one on or off; off ones stay listed but never fire. */
export function toggleReminder(id: string, on: boolean): Reminder {
	const reminder = reminders().find((item) => item.id === id);
	if (!reminder) throw new Error("没有这个提醒");
	reminder.on = on;
	// Coming back on, a repeating reminder fires from its next occurrence, not from where it left off.
	if (on && reminder.repeat !== "once" && reminder.at <= Date.now()) reminder.at = nextAfter(reminder, Date.now() - 60_000);
	save();
	return reminder;
}

/** A reminder by id, for the page after an edit. */
export function reminderById(id: string): Reminder | undefined {
	return reminders().find((item) => item.id === id);
}

// ---- 如心's tools ----

export const REMINDER_TOOLS = ["set_reminder", "update_reminder", "list_reminders", "delete_reminder", "toggle_reminder"] as const;

/** The schedule fields set_reminder and update_reminder share. */
const scheduleParams = {
	repeat: Type.Union([Type.Literal("once"), Type.Literal("daily"), Type.Literal("weekly"), Type.Literal("monthly")], {
		description: "once 只提醒一次；daily 每天、weekly 每周、monthly 每月循环",
	}),
	at: Type.Optional(Type.Number({ description: "一次性的提醒时间，epoch 毫秒" })),
	hour: Type.Optional(Type.Number({ description: "循环提醒的几点，0-23" })),
	minute: Type.Optional(Type.Number({ description: "循环提醒的几分，0-59，默认 0" })),
	weekdays: Type.Optional(
		Type.Array(Type.Number(), { description: "weekly 用：每周哪几天，0=周日，1=周一…6=周六，可以多选，比如周一三五是 [1,3,5]" }),
	),
	monthDay: Type.Optional(Type.Number({ description: "monthly 用：每月几号，1-28" })),
};

/** A schedule from her tool call, in the shape the file's writers take. */
function scheduleOf(params: { repeat: Repeat; at?: number; hour?: number; minute?: number; weekdays?: number[]; monthDay?: number }) {
	return {
		repeat: params.repeat,
		at: params.at ?? nextFromClock(params),
		weekdays: params.weekdays,
		monthDay: params.monthDay,
		hour: params.hour ?? 9,
		minute: params.minute ?? 0,
	};
}

/** Her tools for her own reminders: set, change, look up, delete, pause or resume. They only write this file. */
export function remindersExtension(): ExtensionFactory {
	return (pi) => {
		pi.registerTool(
			defineTool({
				name: "set_reminder",
				label: "定提醒",
				description: `给自己定一个提醒，到时间你会被自动唤醒，然后按提醒的内容开口、做事。
- 对方说"下午两点提醒我xx""每天早上八点叫我xx"这类话时用，先应一声（"好的，我定个闹钟"），再调用这个工具。
- text 写清到时间要做什么，最好带上对方原话的要点，到时间你只看得到这句话。
- repeat 选 once（只提醒一次）或 daily / weekly / monthly（循环）。循环的给 hour、minute；weekly 还要给 weekdays（每周哪几天，可多选，如周一三五 [1,3,5]，0=周日），monthly 给 monthDay（1-28）。一次性的给 at（epoch 毫秒）。
- 一次性提醒做完事要删掉；循环的不用删。`,
				parameters: Type.Object({
					text: Type.String({ description: `提醒内容，${MAX_TEXT} 字以内，到时间你要做什么` }),
					...scheduleParams,
				}),
				async execute(_id, params) {
					try {
						const reminder = addReminder({ text: params.text, ...scheduleOf(params), on: true, by: "serene" });
						return text(`定好了，${describe(reminder)}。到时间你会自动被唤醒。`);
					} catch (error) {
						return text(error instanceof Error ? error.message : String(error));
					}
				},
			}),
		);

		pi.registerTool(
			defineTool({
				name: "update_reminder",
				label: "改提醒",
				description: `改一个已有的提醒：内容、循环方式、时间、每周哪几天都能改，id 不变。
- 对方说"那个提醒改成每周一三五""改到下午三点"时用，不要删了重建。id 从 list_reminders 里拿。
- 改的是整份提醒：text 和时间要整套给全，没变的照原样填上（先 list_reminders 看原来的）。参数规则和 set_reminder 一样。
- 改完提醒是开着的。`,
				parameters: Type.Object({
					id: Type.String({ description: "提醒的 id" }),
					text: Type.String({ description: `提醒内容，${MAX_TEXT} 字以内，没改就照原样填` }),
					...scheduleParams,
				}),
				async execute(_id, params) {
					try {
						const reminder = updateReminder(params.id, { text: params.text, ...scheduleOf(params), on: true });
						return text(`改好了，${describe(reminder)}。`);
					} catch (error) {
						return text(error instanceof Error ? error.message : String(error));
					}
				},
			}),
		);

		pi.registerTool(
			defineTool({
				name: "list_reminders",
				label: "看提醒",
				description: "看看现在有哪些提醒：什么内容、什么时候提醒、是不是循环、开没开着。",
				parameters: Type.Object({}),
				async execute() {
					const list = listReminders().filter((item) => item.firedAt === undefined);
					if (list.length === 0) return text("现在没有定着的提醒。");
					return text(list.map((item) => describe(item)).join("\n"));
				},
			}),
		);

		pi.registerTool(
			defineTool({
				name: "delete_reminder",
				label: "删提醒",
				description: "删掉一个提醒。一次性提醒做完事就用它删掉；对方说不要某个提醒了也用它。id 从 set_reminder 的回答或 list_reminders 里拿。",
				parameters: Type.Object({
					id: Type.String({ description: "提醒的 id" }),
				}),
				async execute(_id, params) {
					try {
						deleteReminder(params.id);
						return text("删掉了。");
					} catch (error) {
						return text(error instanceof Error ? error.message : String(error));
					}
				},
			}),
		);

		pi.registerTool(
			defineTool({
				name: "toggle_reminder",
				label: "开关提醒",
				description: "停用或恢复一个提醒。停用的还在列表里但不会再提醒；对方说「先别提醒了」就停用，说「恢复」就再打开。不再用的提醒建议删掉而不是一直停用着。",
				parameters: Type.Object({
					id: Type.String({ description: "提醒的 id" }),
					on: Type.Boolean({ description: "true 恢复提醒，false 停用" }),
				}),
				async execute(_id, params) {
					try {
						const reminder = toggleReminder(params.id, params.on);
						return text(`${reminder.on ? "恢复" : "停用"}了「${clipText(reminder.text)}」。`);
					} catch (error) {
						return text(error instanceof Error ? error.message : String(error));
					}
				},
			}),
		);
	};
}

/** A one-off with no at given fires at the next hour:minute the clock shows; the model said it in words. */
function nextFromClock(params: { hour?: number; minute?: number }): number {
	const date = new Date();
	date.setHours(clamp(params.hour, 0, 23, date.getHours()), clamp(params.minute, 0, 59, date.getMinutes()), 0, 0);
	if (date.getTime() <= Date.now()) date.setDate(date.getDate() + 1);
	return date.getTime();
}

/** One reminder as her tools tell it. */
function describe(reminder: Reminder): string {
	const when =
		reminder.repeat === "once"
			? new Date(reminder.at).toLocaleString("zh-CN", { hour12: false })
			: `${scheduleWord(reminder)} ${reminder.hour}:${String(reminder.minute).padStart(2, "0")}`;
	// The whole text: a clipped one reads to her (and to the user) as if the reminder itself had been cut.
	return `${reminder.id}｜${when}${reminder.on ? "" : "｜已停用"}｜${reminder.text}`;
}

const WEEKDAY_WORDS = ["日", "一", "二", "三", "四", "五", "六"];

/** Which days a repeating reminder fires on, in words: "每周一、三、五", "每月 5 号", "每天". */
function scheduleWord(reminder: Reminder): string {
	if (reminder.repeat === "weekly") {
		// Sunday last, the way a Chinese week reads.
		const days = (reminder.weekdays ?? [1]).slice().sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
		return `每周${days.map((day) => WEEKDAY_WORDS[day]).join("、")}`;
	}
	if (reminder.repeat === "monthly") return `每月 ${reminder.monthDay} 号`;
	return repeatWord(reminder.repeat);
}

function repeatWord(repeat: Repeat): string {
	return repeat === "daily" ? "每天" : repeat === "weekly" ? "每周" : repeat === "monthly" ? "每月" : "一次";
}

function clipText(value: string): string {
	return value.length > 40 ? `${value.slice(0, 40)}…` : value;
}

function text(value: string): { content: [{ type: "text"; text: string }]; details: undefined } {
	return { content: [{ type: "text", text: value }], details: undefined };
}
