import assert from "node:assert/strict";
import test from "node:test";
import type { TaskOutput } from "@orvlet/services";
import { buildSidePaneOverview } from "./sidePaneOverviewModel.js";
import { SHORTCUT_COMMANDS } from "@orvlet/shared";

const out = (o: Partial<TaskOutput> & { id: string }): TaskOutput => ({
  kind: "file", title: o.id, source: "write", toolCallId: "t", createdAt: 1, ...o,
});

test("overview groups artifacts, changed files and links with limits", () => {
  const outputs = [
    out({ id: "a", kind: "artifact", path: "report.html", title: "Report", createdAt: 5 }),
    out({ id: "l", kind: "link", url: "https://example.com/x", title: "Site", createdAt: 4 }),
    out({ id: "bad", kind: "link", url: "javascript:alert(1)" }),
    out({ id: "d", kind: "artifact", path: "gone.html", action: "deleted" }),
  ];
  const o = buildSidePaneOverview({
    outputs,
    changedFilePaths: ["src/a.ts", "src/a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"],
    workspacePath: "/w",
  });
  assert.equal(o.artifacts.length, 1);
  assert.equal(o.artifacts[0]!.label, "Report");
  assert.equal(o.links.length, 1);
  assert.equal(o.links[0]!.detail, "https://example.com/x");
  assert.equal(o.changedFiles.length, 5);
  assert.equal(o.totals.changedFiles, 6);
});

test("reopen shortcut command is registered", () => {
  assert.ok(SHORTCUT_COMMANDS.some((c: { id: string }) => c.id === "reopenClosedSidePaneTab"));
});
