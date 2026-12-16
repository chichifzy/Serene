import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.SERENE_HOME = mkdtempSync(join(tmpdir(), "serene-approval-"));
const { ApprovalGate, parseReview, reviewOperation } = await import("../src/approval.ts");
const { loadTrust, saveTrust, isTrustLevel } = await import("../src/config.ts");

test("legacy preferences migrate safely; new levels round trip", () => {
	const file = join(process.env.SERENE_HOME!, "preferences.json");
	for (const trust of [0, 1, 2, 3]) {
		writeFileSync(file, JSON.stringify({ trust }));
		assert.equal(loadTrust(), 0);
		assert.equal(JSON.parse(readFileSync(file, "utf8")).trustVersion, 2);
	}
	for (const trust of [0, 1, 2] as const) { saveTrust(trust); assert.equal(loadTrust(), trust); }
	assert.equal(isTrustLevel(3), false);
	writeFileSync(file, "broken");
	assert.equal(loadTrust(), 0);
});

test("review result is strict", () => {
	assert.deepEqual(parseReview('{"approved":false,"reason":"范围过大"}'), { approved: false, reason: "范围过大" });
	for (const value of ['{"approved":"true","reason":"ok"}', '{}', '{"approved":true,"reason":""}', '批准']) {
		assert.throws(() => parseReview(value));
	}
});

function harness(level: 0 | 1 | 2, reviewer: any = async () => ({ approved: true, reason: "符合目标" })) {
	const handlers = new Map<string, Function[]>();
	const notices: any[] = [], entries: any[] = [], requests: any[] = [];
	let calls = 0;
	const gate = new ApprovalGate({
		requested: (r) => { requests.push(r); queueMicrotask(() => gate.answer(r.id, true)); },
		settled: () => {}, reviewed: (n) => notices.push(n),
	}, () => level, async (...args) => { calls++; return reviewer(...args); });
	const factory = gate.extension("如心", undefined, "main", {} as any);
	(factory as any)({ on: (name: string, fn: Function) => handlers.set(name, [...(handlers.get(name) ?? []), fn]), appendEntry: (...args: any[]) => entries.push(args) });
	for (const fn of handlers.get("message_end") ?? []) fn({ message: { role: "user", content: "只检查文件，不要丢弃修改" } });
	const controller = new AbortController();
	const ctx = { cwd: "/tmp", model: { id: "same-model" }, signal: controller.signal };
	return { notices, entries, requests, controller, calls: () => calls,
		tool: (toolName: string, input: Record<string, unknown>) => handlers.get("tool_call")![0]({ toolName, input }, ctx),
		run: (command: string) => handlers.get("tool_call")![0]({ toolName: "bash", input: { command } }, ctx) };
}

test("skill definitions must use dedicated tools at every trust level", async () => {
	const root = join(process.env.SERENE_HOME!, "skills");
	const file = join(root, "example", "SKILL.md");
	for (const level of [0, 1, 2] as const) {
		const h = harness(level);
		for (const tool of ["write", "edit"]) {
			assert.equal((await h.tool(tool, { path: file })).block, true);
		}
		for (const command of [
			`echo text > "${file}"`, `echo text >> "${file}"`, `tee "${file}"`,
			`cp /tmp/source "${file}"`, `mv "${file}" /tmp/other`, `rm "${file}"`,
			`sed -i '' s/a/b/ "${file}"`, `cd "${root}/example" && echo text > SKILL.md`,
			`bash -c 'echo text > "${file}"'`, `rm -r "${root}/example"`,
			`python3 -c 'open("${file}", "w").write("text")'`,
			`node -e 'require("fs").writeFileSync("${file}", "text")'`,
		]) assert.equal((await h.run(command))?.block, true, command);
		assert.equal(h.requests.length, 0);
		assert.equal(h.calls(), 0);
		for (const tool of ["create_skill", "update_skill"]) assert.equal(await h.tool(tool, {}), undefined);
	}
});

test("skill reads, auxiliary files and unrelated definitions are not workflow-blocked", async () => {
	const h = harness(2);
	const root = join(process.env.SERENE_HOME!, "skills/example");
	for (const path of [join(root, "scripts/run.py"), join(root, "references/notes.md"), "/tmp/another/SKILL.md"]) {
		assert.equal(await h.tool("write", { path }), undefined);
	}
	assert.equal(await h.tool("read", { path: join(root, "SKILL.md") }), undefined);
	assert.equal(await h.run(`cat "${root}/SKILL.md"`), undefined);
	assert.equal(await h.run(`echo text > "${root}/scripts/run.py"`), undefined);
	assert.equal(await h.run(`node -e 'require("fs").readFileSync("${root}/SKILL.md")'`), undefined);
});

test("ordinary commands pass at every level", async () => {
	for (const level of [0, 1, 2] as const) {
		const h = harness(level); assert.equal(await h.run("pwd"), undefined);
		assert.equal(h.requests.length, 0); assert.equal(h.calls(), 0);
	}
});

test("level 0 asks user; level 2 bypasses important operations", async () => {
	const manual = harness(0); await manual.run("git reset --hard"); assert.equal(manual.requests.length, 1);
	const bypass = harness(2); await bypass.run("git reset --hard"); assert.equal(bypass.requests.length, 0); assert.equal(bypass.calls(), 0);
});

test("AI approves using goal and exact operation; notice is persisted", async () => {
	const h = harness(1, async (_runtime: any, model: any, input: string) => {
		assert.equal(model.id, "same-model");
		const data = JSON.parse(input); assert.match(data.goal, /不要丢弃修改/); assert.equal(data.input.command, "git reset --hard");
		return { approved: true, reason: "测试批准" };
	});
	assert.equal(await h.run("git reset --hard"), undefined);
	assert.match(h.notices[0].text, /^AI 审批通过了操作/); assert.equal(h.entries.length, 1); assert.equal(h.requests.length, 0);
	assert.equal(h.notices[0].status, "approved");
	assert.equal(h.notices[0].operation, "执行命令");
	assert.equal(h.notices[0].detail, "git reset --hard");
	assert.equal(h.entries[0][1].status, "approved");
});

test("AI refusal blocks; errors fall back to user", async () => {
	const refused = harness(1, async () => ({ approved: false, reason: "未授权" }));
	assert.equal((await refused.run("git reset --hard")).block, true); assert.equal(refused.requests.length, 0);
	const failed = harness(1, async () => { throw new Error("provider failed"); });
	assert.equal(await failed.run("git reset --hard"), undefined); assert.equal(failed.requests.length, 1);
	assert.match(failed.notices[0].text, /转为由你确认/);
	assert.equal(refused.notices[0].status, "rejected");
	assert.equal(refused.notices[0].reason, "未授权");
	assert.equal(failed.notices[0].status, "unavailable");
});

test("cancellation never executes or falls back to user", async () => {
	let ready!: () => void;
	const started = new Promise<void>((r) => ready = r);
	const h = harness(1, async () => { ready(); return new Promise(() => {}); });
	const running = h.run("git reset --hard"); await started; h.controller.abort();
	assert.equal((await running).block, true); assert.equal(h.requests.length, 0); assert.equal(h.notices.length, 0);
});

test("review model call starts an isolated tool-free conversation", async () => {
	const runtime = { completeSimple: async (model: any, context: any) => {
		assert.equal(model.id, "same-model"); assert.equal(context.messages.length, 1); assert.equal(context.tools, undefined);
		assert.match(context.systemPrompt, /独立的操作审批员/);
		return { stopReason: "stop", content: [{ type: "text", text: '{"approved":true,"reason":"符合目标"}' }] };
	} };
	assert.equal((await reviewOperation(runtime as any, { id: "same-model" } as any, "input", new AbortController().signal)).approved, true);
});
