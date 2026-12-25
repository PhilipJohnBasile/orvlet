// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/saved-workflow-editor-protocol.test.ts
// Visual workflow editor methods (specs/visual-workflow-editor.md): `workflows/check|save|versions|
// getVersion|restoreVersion` against a real project directory. Saves pass the workflow analyzer,
// are optimistic on the file's SHA-256, keep the replaced file as a version, and a restore brings
// the earlier bytes back. The methods never touch a session, a run or an automation.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { listSavedWorkflows, parseSavedWorkflow, SAVED_WORKFLOW_MAX_VERSIONS } from "@orvlet/core";
import {
  compileVisualWorkflowGraph,
  readVisualWorkflowGraphFromScript,
  VISUAL_WORKFLOW_TEMPLATES,
  type VisualWorkflowGraph,
} from "@orvlet/shared";
import {
  checkSavedWorkflowScriptOp,
  getSavedWorkflowVersionOp,
  listSavedWorkflowVersionsOp,
  restoreSavedWorkflowVersionOp,
  saveSavedWorkflowScriptOp,
} from "../src/orvlet-protocol/saved-workflow-editor.ts";
import { getSavedWorkflowOp, updateSavedWorkflowMetaOp } from "../src/orvlet-protocol/saved-workflows.ts";

// The handlers must not need a server context: they own no session, run or automation state.
const NO_CONTEXT = new Proxy(
  {},
  {
    get(_target, property) {
      throw new Error(`editor method read server context.${String(property)}`);
    },
  },
) as never;

const template = VISUAL_WORKFLOW_TEMPLATES[0]!;
const argNames = Object.keys(template.args);
const meta = { description: template.description, args: template.args };

async function project() {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-visual-workflow-"));
  const workspace = { workspacePath: dir, workspaceKey: dir };
  return { dir, workspace, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

function edited(graph: VisualWorkflowGraph): VisualWorkflowGraph {
  return {
    ...graph,
    nodes: graph.nodes.map((node) => (node.id === "test" ? { ...node, title: "Run the unit tests" } : node)),
  };
}

test("check returns the CreateWorkflow display: the confirmation graph for a valid script, diagnostics otherwise", async () => {
  const { workspace, cleanup } = await project();
  try {
    const script = compileVisualWorkflowGraph(template.graph, { argNames });
    const ok = await checkSavedWorkflowScriptOp(NO_CONTEXT, { workspace, script });
    assert.equal(ok.ok, true);
    assert.equal(ok.display.kind, "create_workflow");
    assert.equal(ok.display.errorCount, 0);
    const graphText = JSON.stringify(ok.display.causalityGraph);
    for (const title of ["Implement the change", "Run the tests", "Fix the failing tests"]) {
      assert.ok(graphText.includes(title), `confirmation graph lacks ${title}`);
    }
    const bad = await checkSavedWorkflowScriptOp(NO_CONTEXT, { workspace, script: 'phase(name);\nreturn 1;\n' });
    assert.equal(bad.ok, false);
    assert.ok(bad.display.errorCount > 0);
  } finally {
    await cleanup();
  }
});

test("save creates, refuses stale or duplicate writes, keeps versions and restore brings the bytes back", async () => {
  const { dir, workspace, cleanup } = await project();
  try {
    const v1 = compileVisualWorkflowGraph(template.graph, { argNames });
    const created = await saveSavedWorkflowScriptOp(NO_CONTEXT, { workspace, name: "ship", meta, script: v1, expectedSha256: null });
    assert.equal(created.ok, true);
    assert.ok(created.ok);
    assert.equal(created.keptVersionId, undefined);
    const file = join(dir, ".orvlet", "workflows", "ship.dwf.ts");
    const v1Bytes = await readFile(file, "utf8");

    // The saved file is an ordinary saved workflow whose script reads back as the same graph.
    const got = await getSavedWorkflowOp(NO_CONTEXT, { workspace, name: "ship" });
    assert.ok(got.ok);
    assert.equal(got.sha256, created.sha256);
    const read = readVisualWorkflowGraphFromScript(got.script, { argNames });
    assert.ok(read.ok);
    assert.deepEqual(read.graph, template.graph);
    assert.deepEqual(listSavedWorkflows({ cwd: dir, scope: "project" }).entries.map((entry) => entry.name), ["ship"]);

    // Creating again under the same name is a conflict, not an overwrite.
    const duplicate = await saveSavedWorkflowScriptOp(NO_CONTEXT, { workspace, name: "ship", meta, script: v1, expectedSha256: null });
    assert.equal(duplicate.ok, false);
    assert.equal(!duplicate.ok && duplicate.reason, "conflict");

    // A script the analyzer rejects is never written.
    const rejected = await saveSavedWorkflowScriptOp(NO_CONTEXT, {
      workspace,
      name: "ship",
      meta,
      script: "const x: number = 'no';\nreturn x;\n",
      expectedSha256: created.sha256,
    });
    assert.equal(!rejected.ok && rejected.reason, "compile_failed");
    assert.ok(!rejected.ok && (rejected.display?.errorCount ?? 0) > 0);
    assert.equal(await readFile(file, "utf8"), v1Bytes);

    // Edit and save against the opened SHA: the replaced file becomes a version.
    const v2 = compileVisualWorkflowGraph(edited(template.graph), { argNames });
    const saved = await saveSavedWorkflowScriptOp(NO_CONTEXT, { workspace, name: "ship", meta, script: v2, expectedSha256: created.sha256 });
    assert.ok(saved.ok);
    assert.ok(saved.keptVersionId);

    // A second editor still holding v1's SHA cannot overwrite v2.
    const stale = await saveSavedWorkflowScriptOp(NO_CONTEXT, { workspace, name: "ship", meta, script: v1, expectedSha256: created.sha256 });
    assert.equal(!stale.ok && stale.reason, "conflict");
    assert.equal(!stale.ok && stale.currentSha256, saved.sha256);

    const versions = await listSavedWorkflowVersionsOp(NO_CONTEXT, { workspace, name: "ship" });
    assert.ok(versions.ok);
    assert.equal(versions.versions.length, 1);
    assert.equal(versions.versions[0]!.sha256, created.sha256);
    assert.equal(versions.versions[0]!.id, saved.keptVersionId);
    // Versions live beside the workflows directory and never appear as workflows.
    assert.deepEqual(listSavedWorkflows({ cwd: dir, scope: "project" }).entries.map((entry) => entry.name), ["ship"]);
    assert.deepEqual(await readdir(join(dir, ".orvlet", "workflow-versions", "ship")), [`${saved.keptVersionId}.dwf.ts`]);

    const version = await getSavedWorkflowVersionOp(NO_CONTEXT, { workspace, name: "ship", versionId: saved.keptVersionId });
    assert.ok(version.ok);
    assert.equal(version.script, parseSavedWorkflow(v1Bytes).ok ? (parseSavedWorkflow(v1Bytes) as { script: string }).script : "");

    // Restore needs the current SHA; a stale one is refused.
    const staleRestore = await restoreSavedWorkflowVersionOp(NO_CONTEXT, {
      workspace,
      name: "ship",
      versionId: saved.keptVersionId,
      expectedSha256: created.sha256,
    });
    assert.equal(!staleRestore.ok && staleRestore.reason, "conflict");
    const restored = await restoreSavedWorkflowVersionOp(NO_CONTEXT, {
      workspace,
      name: "ship",
      versionId: saved.keptVersionId,
      expectedSha256: saved.sha256,
    });
    assert.ok(restored.ok);
    assert.equal(restored.sha256, created.sha256);
    assert.equal(await readFile(file, "utf8"), v1Bytes);
    // The restore kept v2 as a version, so it can be undone.
    const after = await listSavedWorkflowVersionsOp(NO_CONTEXT, { workspace, name: "ship" });
    assert.ok(after.ok);
    assert.deepEqual(after.versions.map((entry) => entry.sha256).sort(), [created.sha256, saved.sha256].sort());

    // Path tricks in names and version ids are refused.
    const traversal = await getSavedWorkflowVersionOp(NO_CONTEXT, { workspace, name: "ship", versionId: "../../workflows/ship" });
    assert.deepEqual(traversal, { ok: false, reason: "not_found" });
    const badName = await saveSavedWorkflowScriptOp(NO_CONTEXT, { workspace, name: "../x", meta, script: v1, expectedSha256: null });
    assert.equal(!badName.ok && badName.reason, "invalid_name");
  } finally {
    await cleanup();
  }
});

test("restoring a version that no longer compiles is refused; metadata edits keep a version too", async () => {
  const { dir, workspace, cleanup } = await project();
  try {
    const v1 = compileVisualWorkflowGraph(template.graph, { argNames });
    const created = await saveSavedWorkflowScriptOp(NO_CONTEXT, { workspace, name: "ship", meta, script: v1, expectedSha256: null });
    assert.ok(created.ok);
    const metaSaved = await updateSavedWorkflowMetaOp(NO_CONTEXT, {
      workspace,
      name: "ship",
      meta: { ...meta, description: "Changed description" },
    });
    assert.ok(metaSaved.ok);
    const versions = await listSavedWorkflowVersionsOp(NO_CONTEXT, { workspace, name: "ship" });
    assert.ok(versions.ok);
    assert.equal(versions.versions.length, 1);
    assert.equal(versions.versions[0]!.description, template.description);

    // Plant a kept version whose script does not compile.
    const versionsDir = join(dir, ".orvlet", "workflow-versions", "ship");
    const badId = "20000101T000000000Z-000000000000";
    await writeFile(join(versionsDir, `${badId}.dwf.ts`), "/* orvlet-workflow\ndescription: old\n*/\nreturn missing;\n");
    const current = await getSavedWorkflowOp(NO_CONTEXT, { workspace, name: "ship" });
    assert.ok(current.ok && current.sha256);
    const refused = await restoreSavedWorkflowVersionOp(NO_CONTEXT, {
      workspace,
      name: "ship",
      versionId: badId,
      expectedSha256: current.sha256!,
    });
    assert.equal(!refused.ok && refused.reason, "compile_failed");
  } finally {
    await cleanup();
  }
});

test("only the newest versions are kept", async () => {
  const { workspace, cleanup } = await project();
  try {
    let sha: string | null = null;
    for (let index = 0; index < SAVED_WORKFLOW_MAX_VERSIONS + 3; index += 1) {
      const graph = {
        ...template.graph,
        nodes: template.graph.nodes.map((node) => (node.id === "test" ? { ...node, title: `Run the tests ${index}` } : node)),
      };
      const result = await saveSavedWorkflowScriptOp(NO_CONTEXT, {
        workspace,
        name: "many",
        meta,
        script: compileVisualWorkflowGraph(graph, { argNames }),
        expectedSha256: sha,
      });
      assert.ok(result.ok, JSON.stringify(result));
      sha = result.sha256;
      // Version ids carry millisecond timestamps; keep them distinct.
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const versions = await listSavedWorkflowVersionsOp(NO_CONTEXT, { workspace, name: "many" });
    assert.ok(versions.ok);
    assert.equal(versions.versions.length, SAVED_WORKFLOW_MAX_VERSIONS);
    assert.ok(versions.versions[0]!.savedAt >= versions.versions.at(-1)!.savedAt);
  } finally {
    await cleanup();
  }
});
