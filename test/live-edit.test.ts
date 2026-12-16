import assert from "node:assert/strict";
import { test } from "node:test";
import { editPairs, type EditProgress, LiveEdits, lineCounts } from "../src/live-edit.ts";

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

test("line counts match a line diff", () => {
	assert.deepEqual(lineCounts("a\nb\nc\n", "a\nB\nc\nd\n"), { added: 2, removed: 1 });
	assert.deepEqual(lineCounts("", "x\ny"), { added: 2, removed: 0 });
	assert.deepEqual(lineCounts("same", "same"), { added: 0, removed: 0 });
});

test("edit pairs accept every shape Pi takes, half-streamed ones too", () => {
	assert.deepEqual(editPairs({ edits: [{ oldText: "a", newText: "b" }, { oldText: "c" }] }), [
		{ oldText: "a", newText: "b" },
		{ oldText: "c", newText: "" },
	]);
	assert.deepEqual(editPairs({ edits: { oldText: "a", newText: "b" } }), [{ oldText: "a", newText: "b" }]);
	assert.deepEqual(editPairs({ oldText: "a", newText: "b" }), [{ oldText: "a", newText: "b" }]);
	assert.deepEqual(editPairs({ path: "x" }), []);
});

test("an edit counts up as it streams and its line goes when it fails", async () => {
	const sent: EditProgress[] = [];
	const live = new LiveEdits("/tmp", (p) => sent.push(p), async () => undefined);
	live.update("1", "edit", { path: "notes.md", edits: [{ oldText: "a\nb", newText: "a" }] });
	await wait(10);
	live.update("1", "edit", { path: "notes.md", edits: [{ oldText: "a\nb", newText: "a\nx\ny" }] });
	await wait(200);
	assert.equal(sent.at(-1)?.verb, "正在修改");
	assert.deepEqual([sent.at(-1)?.added, sent.at(-1)?.removed], [2, 1]);
	live.end("1", false);
	assert.equal(sent.at(-1)?.state, "gone");
});

test("a write counts against the file as it is, or as new", async () => {
	const sent: EditProgress[] = [];
	const files: Record<string, string> = { "/tmp/a.md": "one\ntwo\n" };
	const live = new LiveEdits("/tmp", (p) => sent.push(p), async (file) => files[file]);
	live.update("w", "write", { path: "a.md", content: "one\n" });
	live.update("n", "write", { path: "b.md", content: "x\n" });
	await wait(200);
	const of = (id: string) => sent.filter((p) => p.id === id).at(-1);
	assert.deepEqual([of("w")?.verb, of("w")?.added, of("w")?.removed], ["正在写入", 0, 1]);
	assert.deepEqual([of("n")?.verb, of("n")?.added, of("n")?.removed], ["正在新建", 1, 0]);
	live.clear();
	assert.equal(sent.filter((p) => p.state === "gone").length, 2);
});
