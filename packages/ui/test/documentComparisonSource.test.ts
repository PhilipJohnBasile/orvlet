import assert from "node:assert/strict";
import test from "node:test";
import { comparisonSourceTarget } from "../src/document-comparison/documentComparisonSource.js";
const selected = [{ name: "source.txt", path: "/same/source.txt", relativePath: "source.txt", type: "file" as const }];
const row = { filePath: "source.txt", status: "done" as const, values: ["owned"] };
test("equal paths retain distinct authoritative workspace and exact remote lease", () => {
  const a = comparisonSourceTarget(row, selected, { workspacePath: "/same", workspaceIdentity: " remote:A ", remoteSessionId: " A " });
  const b = comparisonSourceTarget(row, selected, { workspacePath: "/same", workspaceIdentity: "remote:B", remoteSessionId: "B" });
  assert.equal(a?.path, b?.path);
  assert.equal(a?.workspaceIdentity, "remote:A");
  assert.equal(a?.workspaceRemoteSessionId, " A ");
  assert.equal(b?.workspaceIdentity, "remote:B");
  assert.equal(b?.workspaceRemoteSessionId, "B");
});
test("failed/pending and foreign result paths cannot open a comparison source", () => {
  for (const status of ["error", "pending"] as const) assert.equal(comparisonSourceTarget({ ...row, status }, selected, { workspacePath: "/same" }), null);
  for (const path of ["other.txt", "../source.txt", "/same/source.txt", "folder//source.txt", "folder/", "folder/./source.txt", "source\0.txt", "C:source.txt", "%2e%2e/source.txt", "folder\\source.txt"]) {
    const entries = [...selected, { ...selected[0]!, relativePath: path }];
    assert.equal(comparisonSourceTarget({ ...row, filePath: path }, path === "other.txt" ? selected : entries, { workspacePath: "/same" }), null);
  }
});
