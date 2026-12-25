import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { archiveTaskFromHeader, headerArchiveTarget } from "../src/sidebar-tasks/headerTaskArchive.js";

const meta = { taskId: "task-1", title: "Header task", workspacePath: "/project" } as OrvletTaskMeta;

test("a header archive joins the sidebar Undo owner with the header's remote route", async () => {
  const calls: string[] = [];
  let recorded: unknown = null;
  const result = await archiveTaskFromHeader({
    archive: async () => {
      calls.push("archive");
      return meta;
    },
    scope: { workspaceIdentity: "remote:ssh:host-a:/project", remoteSessionId: "connection-a" },
    onArchived: () => calls.push("caches"),
    afterArchived: (targets) => {
      calls.push("undo");
      recorded = targets;
    },
    onFailed: () => calls.push("failed"),
  });
  assert.equal(result, meta);
  assert.deepEqual(calls, ["archive", "caches", "undo"]);
  assert.deepEqual(recorded, [
    {
      task: { ...meta, workspaceIdentity: "remote:ssh:host-a:/project" },
      remoteSessionId: "connection-a",
    },
  ]);
});

test("a failed header archive is reported and never offered for Undo", async () => {
  const calls: string[] = [];
  const failure = new Error("Host unavailable");
  const result = await archiveTaskFromHeader({
    archive: async () => {
      throw failure;
    },
    scope: {},
    onArchived: () => calls.push("caches"),
    afterArchived: () => calls.push("undo"),
    onFailed: (error) => calls.push(error === failure ? "failed" : "other"),
  });
  assert.equal(result, null);
  assert.deepEqual(calls, ["failed"]);
});

test("a local header archive target carries no remote route and blank identities are ignored", () => {
  assert.deepEqual(headerArchiveTarget(meta, { workspaceIdentity: "  ", remoteSessionId: null }), { task: meta });
  const remoteMeta = { ...meta, workspaceIdentity: "remote:ssh:host-b:/project" } as OrvletTaskMeta;
  assert.deepEqual(headerArchiveTarget(remoteMeta, {}), { task: remoteMeta });
});
