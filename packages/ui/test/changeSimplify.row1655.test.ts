// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/changeSimplify.row1655.test.ts
// Simplify changes (specs/simplify-changes.md; ledger row 1655): applying one accepted edit through
// a file-service double that behaves like the Host's (version check on write).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { ChangeSimplifyEdit } from "@orvlet/shared/change-review";
import { applyChangeSimplifyEditToWorkspace, applySimplifyEditToText, findSimplifyEditFile } from "@/lib/changeSimplify.js";
import { useChangeReviewStore } from "@/lib/changeReviewStore.js";

function sha(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

function fakeFiles(initial: Record<string, string>) {
  const files = new Map(Object.entries(initial));
  const writes: Array<{ path: string; content: string }> = [];
  const reads: string[] = [];
  return {
    files,
    writes,
    reads,
    service: {
      async readWorkspaceTextFile({ path }: { workspaceRoot: string; path: string }) {
        reads.push(path);
        const content = files.get(path);
        if (content === undefined) return { status: "missing" as const, message: "The file does not exist." };
        return { status: "ok" as const, path, content, version: { sha256: sha(content), size: content.length, mtimeMs: 1 } };
      },
      async writeWorkspaceTextFile({ path, content, expectedSha256 }: { workspaceRoot: string; path: string; content: string; expectedSha256: string }) {
        const current = files.get(path);
        if (current === undefined || sha(current) !== expectedSha256) {
          return { status: "conflict" as const, current: current === undefined ? null : { version: { sha256: sha(current), size: current.length, mtimeMs: 2 }, content: current } };
        }
        files.set(path, content);
        writes.push({ path, content });
        return { status: "saved" as const, version: { sha256: sha(content), size: content.length, mtimeMs: 3 } };
      },
    },
  };
}

const reviewed = [
  { changePath: "/repo/src/app.ts", displayPath: "src/app.ts", patch: "@@", fingerprint: "1:0:x" },
  { changePath: "/repo/src/b.ts", displayPath: "src/b.ts", patch: "@@", fingerprint: "1:0:y" },
];

function edit(extra: Partial<ChangeSimplifyEdit>): ChangeSimplifyEdit {
  return { id: "s1", path: "src/app.ts", kind: "duplication", title: "t", body: "", search: "dup();\n", replace: "", startLine: 2, endLine: 2, patch: "@@", ...extra };
}

test("Accept writes only the edited file, with the version that was read", async () => {
  const fake = fakeFiles({ "/repo/src/app.ts": "keep();\ndup();\nend();\n", "/repo/src/b.ts": "other();\n" });
  const outcome = await applyChangeSimplifyEditToWorkspace({ fileService: fake.service as never, workspaceRoot: "/repo", edit: edit({}), reviewed });
  assert.deepEqual(outcome, { ok: true });
  assert.deepEqual(fake.writes, [{ path: "/repo/src/app.ts", content: "keep();\nend();\n" }]);
  assert.equal(fake.files.get("/repo/src/b.ts"), "other();\n");
});

test("stale search text, ambiguity, an unreviewed path and a concurrent change write nothing", async () => {
  const fake = fakeFiles({ "/repo/src/app.ts": "keep();\nend();\n", "/repo/src/c.ts": "dup();\n" });
  const missing = await applyChangeSimplifyEditToWorkspace({ fileService: fake.service as never, workspaceRoot: "/repo", edit: edit({}), reviewed });
  assert.equal(missing.ok, false);
  const unreviewed = await applyChangeSimplifyEditToWorkspace({ fileService: fake.service as never, workspaceRoot: "/repo", edit: edit({ path: "src/c.ts" }), reviewed });
  assert.equal(unreviewed.ok, false);
  assert.ok(!fake.reads.includes("/repo/src/c.ts"), "an unreviewed file is not even read");
  fake.files.set("/repo/src/app.ts", "dup();\ndup();\n");
  const ambiguous = await applyChangeSimplifyEditToWorkspace({ fileService: fake.service as never, workspaceRoot: "/repo", edit: edit({}), reviewed });
  assert.match(ambiguous.ok ? "" : ambiguous.message, /more than once/u);
  // The file changes between the read and the write: the Host refuses, nothing is written.
  fake.files.set("/repo/src/app.ts", "dup();\n");
  const racing = { ...fake.service, async writeWorkspaceTextFile(params: { workspaceRoot: string; path: string; content: string; expectedSha256: string }) {
    fake.files.set(params.path, "someone else\ndup();\n");
    return fake.service.writeWorkspaceTextFile(params);
  } };
  const conflict = await applyChangeSimplifyEditToWorkspace({ fileService: racing as never, workspaceRoot: "/repo", edit: edit({}), reviewed });
  assert.match(conflict.ok ? "" : conflict.message, /nothing was written/u);
  assert.equal(fake.writes.length, 0);
});

test("CRLF files keep CRLF; ./ and b/ prefixes name a reviewed file", () => {
  assert.deepEqual(applySimplifyEditToText("a\r\ndup();\r\nb\r\n", { search: "dup();\n", replace: "" }), { ok: true, text: "a\r\nb\r\n" });
  assert.equal(findSimplifyEditFile({ path: "./src/b.ts" }, reviewed)?.changePath, "/repo/src/b.ts");
  assert.equal(findSimplifyEditFile({ path: "b/src/app.ts" }, reviewed)?.changePath, "/repo/src/app.ts");
});

test("store: decisions apply only to the current, finished pass and a known edit", () => {
  const store = useChangeReviewStore.getState();
  store.begin("k", "op1", "unstaged changes", 1);
  assert.equal(store.setEditState("k", "op1", "s1", { status: "rejected" }), false, "not while running");
  useChangeReviewStore.getState().updateRunning("k", "op1", { status: "done", simplifyEdits: [edit({})] });
  assert.equal(useChangeReviewStore.getState().setEditState("k", "old-op", "s1", { status: "accepted" }), false);
  assert.equal(useChangeReviewStore.getState().setEditState("k", "op1", "s9", { status: "accepted" }), false);
  assert.equal(useChangeReviewStore.getState().setEditState("k", "op1", "s1", { status: "rejected" }), true);
  assert.deepEqual(useChangeReviewStore.getState().entries.k!.editStates, { s1: { status: "rejected" } });
});
