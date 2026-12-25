// Run with: pnpm exec tsx --test packages/services/test/specGraphService.test.ts
// The Local Host Specs tree service (specs/spec-graph.md) over a real temporary project.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSpecGraphService } from "../src/spec-graph/specGraphService.js";

async function withProject(run: (root: string) => Promise<void>): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), "orvlet-spec-graph-service-"));
  const root = join(base, "project");
  try {
    await mkdir(join(root, "docs"), { recursive: true });
    await mkdir(join(root, "specs"), { recursive: true });
    await mkdir(join(base, "outside"), { recursive: true });
    await writeFile(join(root, "docs", "root.md"), "---\nid: root\ntype: architecture-design\ntitle: Root\n---\nbody\n");
    await writeFile(join(root, "docs", "child.md"), "---\nid: child\ntype: module-design\ntitle: Child\nstatus: active\nparent: root\nreferences: [ghost]\n---\nbody\n");
    await writeFile(join(root, "docs", "a.md"), "---\nid: a\ntype: t\nparent: b\n---\n");
    await writeFile(join(root, "docs", "b.md"), "---\nid: b\ntype: t\nparent: a\n---\n");
    await writeFile(join(root, "specs", "auto-commit.md"), "# Auto commit\nSee [sync](sync.md).\n");
    await writeFile(join(root, "specs", "sync.md"), "# Sync\n");
    await writeFile(join(base, "outside", "secret.md"), "---\nid: secret\ntype: t\n---\n");
    await symlink(join(base, "outside"), join(root, "linked"));
    await run(root);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test("graph returns the tree view with implicit nodes and validation problems, never following links", async () => {
  await withProject(async (root) => {
    const service = createSpecGraphService();
    const result = await service.graph({ workspace: { workspacePath: root } });
    assert.equal(result.state, "ready");
    if (result.state !== "ready") return;
    const { view } = result;
    assert.deepEqual(view.nodes.map((n) => n.id), ["a", "auto-commit", "b", "child", "root", "sync"]);
    assert.equal(view.nodeCount, 6);
    assert.equal(view.implicitCount, 2);
    assert.deepEqual(view.counts, { danglingLinks: 1, duplicateIds: 0, parentCycles: 1 });
    const child = view.nodes.find((n) => n.id === "child");
    assert.equal(child?.parent, "root");
    assert.equal(child?.status, "active");
    assert.deepEqual(child?.problems, [{ kind: "dangling-link", detail: "references ghost" }]);
    assert.equal(view.nodes.find((n) => n.id === "a")?.problems[0]?.kind, "parent-cycle");
    assert.equal(view.nodes.find((n) => n.id === "auto-commit")?.implicit, true);
    assert.ok(!view.nodes.some((n) => n.id === "secret"), "a linked folder is not followed");
  });
});

test("graph refuses a remote workspace and a missing or relative path", async () => {
  const service = createSpecGraphService();
  for (const workspace of [
    { workspacePath: "/tmp/x", remoteSessionId: "remote-1" },
    { workspacePath: "/tmp/x", workspaceIdentity: "remote:host/x" },
  ]) {
    const result = await service.graph({ workspace });
    assert.deepEqual(result.state === "unavailable" && result.reason, "remote");
  }
  const relative = await service.graph({ workspace: { workspacePath: "relative/path" } });
  assert.equal(relative.state === "unavailable" && relative.reason, "no-workspace");
  const blank = await service.graph({ workspace: { workspacePath: " " } });
  assert.equal(blank.state === "unavailable" && blank.reason, "no-workspace");
});
