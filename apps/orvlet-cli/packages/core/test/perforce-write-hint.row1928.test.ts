// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/perforce-write-hint.row1928.test.ts
// Ledger row 1928 (specs/workspace-vcs-awareness.md): through the real tool executor, the Write and Edit tools
// report the `p4 edit` hint for a read-only file in a Perforce workspace, leave the file and its permissions
// alone, and work again once the file is opened for edit.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SessionId } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { PermissionService } from "../src/permission/service.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { editToolEntry } from "../src/tool/handlers/edit.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import { writeToolEntry } from "../src/tool/handlers/write.ts";
import { createToolRegistry } from "../src/tool/registry.ts";

function createExecutor(root: string) {
  const registry = createToolRegistry();
  for (const entry of [readToolEntry, editToolEntry, writeToolEntry]) registry.register(entry);
  const executor = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "Approved once" }) },
    emitEvent: async () => undefined,
    sessionId: "session" as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => null,
      saveProjectPermission: async () => null,
    } as never,
    fileSystemPort: new NodeFileSystemAdapter(),
    workingDirectory: root,
    workspaceRoot: root,
    externalDirectoryExemptions: { readWrite: [], readOnly: [] },
    mode: "build",
  } as never);
  let counter = 0;
  return (name: string, input: unknown) => executor.execute({ id: `call_${counter++}`, name, input });
}

test("Write and Edit in a Perforce workspace: a read-only file gets the p4 edit hint, an opened one is written", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row-1928-tools-")));
  try {
    await writeFile(join(root, ".p4config"), "P4CLIENT=ws\n");
    const file = join(root, "src", "synced.txt");
    await mkdir(join(root, "src"));
    await writeFile(file, "depot line\n");
    await chmod(file, 0o444);
    const call = createExecutor(root);
    const read = await call("Read", { file_path: file });
    assert.equal(read.success, true, JSON.stringify(read.error));

    const write = await call("Write", { file_path: file, content: "rewritten by the agent\n" });
    assert.equal(write.success, false);
    assert.match(write.error?.message ?? "", /not opened for edit in this Perforce workspace/u);
    assert.ok((write.error?.message ?? "").includes(`p4 edit "${file}"`), write.error?.message);

    const edit = await call("Edit", { file_path: file, old_string: "depot line", new_string: "edited line" });
    assert.equal(edit.success, false);
    assert.match(edit.error?.message ?? "", /p4 edit/u);

    assert.equal(await readFile(file, "utf8"), "depot line\n");
    assert.equal((await stat(file)).mode & 0o777, 0o444, "the agent did not change the permissions");

    await chmod(file, 0o644); // `p4 edit` made it writable
    const retry = await call("Edit", { file_path: file, old_string: "depot line", new_string: "edited line" });
    assert.equal(retry.success, true, JSON.stringify(retry.error));
    assert.equal(await readFile(file, "utf8"), "edited line\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
