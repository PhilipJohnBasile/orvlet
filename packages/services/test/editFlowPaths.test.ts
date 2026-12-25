// specs/editor-edit-flow.md, "Files that are never tracked": the Local Host accepts only regular,
// non-secret files whose real path is inside the project's real root, and an edit flow request that
// names any other file sends nothing to the model.
// Run with: pnpm exec tsx --test packages/services/test/editFlowPaths.test.ts
import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EDIT_FLOW_REFUSED_PATH, editFlowRequestSchema } from "@orvlet/shared";
import { checkEditFlowPaths } from "../src/editor-completions/editFlowPaths.js";
import { createEditorCompletionService } from "../src/editor-completions/editorCompletionService.js";

async function project() {
  const base = await mkdtemp(join(tmpdir(), "orvlet-edit-flow-paths-"));
  const root = join(base, "project");
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src/api.ts"), "export const a = 1;\n");
  await writeFile(join(root, ".env"), "TOKEN=do-not-send\n");
  await writeFile(join(root, "src/server.pem"), "-----BEGIN PRIVATE KEY-----\n");
  await writeFile(join(base, "outside.ts"), "export const secret = 1;\n");
  await symlink(join(base, "outside.ts"), join(root, "src/escape.ts"));
  await symlink(join(root, ".env"), join(root, "src/config.ts"));
  await writeFile(join(root, "src/original.ts"), "x\n");
  await link(join(root, "src/original.ts"), join(root, "src/hardlinked.ts"));
  await symlink(join(root, "src/api.ts"), join(root, "src/alias.ts"));
  return { base, root, cleanup: () => rm(base, { recursive: true, force: true }) };
}

test("only regular, non-secret files whose real path is inside the project are accepted", async () => {
  const p = await project();
  try {
    const paths = ["src/api.ts", ".env", "src/server.pem", "src/escape.ts", "src/config.ts", "src/hardlinked.ts", "src", "src/missing.ts", "src/alias.ts"].map((rel) => join(p.root, rel));
    const result = await checkEditFlowPaths({ workspacePath: p.root, paths });
    assert.deepEqual(result.accepted, [
      { path: join(p.root, "src/api.ts"), relativePath: "src/api.ts" },
      { path: join(p.root, "src/alias.ts"), relativePath: "src/api.ts" },
    ]);
    const reasons = Object.fromEntries(result.refused.map((entry) => [entry.path.slice(p.root.length + 1), entry.reason]));
    assert.deepEqual(reasons, {
      ".env": "The file may contain secrets.",
      "src/server.pem": "The file may contain secrets.",
      "src/escape.ts": "The file is outside the project.",
      "src/config.ts": "The file may contain secrets.",
      "src/hardlinked.ts": "The file has other names (hard links).",
      src: "Not a regular file.",
      "src/missing.ts": "The file does not exist.",
    });
    // A project reached through a symbolic link (macOS /tmp → /private/tmp) still works.
    assert.equal((await checkEditFlowPaths({ workspacePath: await realpath(p.root), paths: [join(await realpath(p.root), "src/api.ts")] })).accepted.length, 1);
    const remote = await checkEditFlowPaths({ workspacePath: p.root, workspaceIdentity: "remote:ssh:host:/srv", paths: [join(p.root, "src/api.ts")] });
    assert.deepEqual(remote, { accepted: [], refused: [{ path: join(p.root, "src/api.ts"), reason: "Remote projects are not tracked." }] });
  } finally {
    await p.cleanup();
  }
});

test("the request schema refuses secret paths; synthesizeEditFlow sends nothing for a refused file", async () => {
  const p = await project();
  try {
    const base = { requestId: "f1", workspacePath: p.root, dependents: [] };
    assert.equal(editFlowRequestSchema.safeParse({ ...base, files: [{ path: ".env", diff: "x" }] }).success, false);
    assert.equal(editFlowRequestSchema.safeParse({ ...base, files: [{ path: "src/a.ts", diff: "x" }], dependents: [{ path: "id_rsa", line: 1, symbol: "x" }] }).success, false);
    const sent: string[] = [];
    const service = createEditorCompletionService({
      currentModel: async () => ({ providerId: "local", modelId: "m" }),
      describeProvider: () => ({ providerId: "local", name: "Local", apiType: "openai-chat-completions", baseUrl: null, local: true, keyless: true, privacyFilter: false, engine: false }),
      generateText: async (params) => {
        sent.push(params.prompt);
        return { text: '{"intent": "x", "steps": ["y"]}' };
      },
    });
    const refused = await service.synthesizeEditFlow({ ...base, files: [{ path: "src/api.ts", diff: "-a\n+b" }, { path: "src/escape.ts", diff: "-secret" }] });
    assert.deepEqual(refused, { status: "failed", message: EDIT_FLOW_REFUSED_PATH });
    const viaLink = await service.synthesizeEditFlow({ ...base, files: [{ path: "src/config.ts", diff: "-TOKEN" }] });
    assert.deepEqual(viaLink, { status: "failed", message: EDIT_FLOW_REFUSED_PATH });
    assert.equal(sent.length, 0, "nothing reached the model");
    const allowed = await service.synthesizeEditFlow({ ...base, files: [{ path: "src/api.ts", diff: "-a\n+b" }] });
    assert.equal(allowed.status, "ok");
    assert.equal(sent.length, 1);
    const checked = await service.checkEditFlowPaths({ workspacePath: p.root, paths: [join(p.root, ".env")] });
    assert.equal(checked.accepted.length, 0);
  } finally {
    await p.cleanup();
  }
});

test("completions and edit suggestions refuse files that may contain secrets before sending", async () => {
  const sent: string[] = [];
  const service = createEditorCompletionService({
    currentModel: async () => ({ providerId: "local", modelId: "m" }),
    describeProvider: () => ({ providerId: "local", name: "Local", apiType: "openai-chat-completions", baseUrl: null, local: true, keyless: true, privacyFilter: false, engine: false }),
    generateText: async (params) => {
      sent.push(params.prompt);
      return { text: "x" };
    },
  });
  const message = "AI completions are off for files that may contain secrets.";
  const complete = await service.complete({
    requestId: "c1",
    workspacePath: "/p",
    path: "/p/.env.local",
    fileName: ".env.local",
    languageId: "env",
    prefix: "TOKEN=",
    suffix: "",
    indentUnit: "  ",
    multiline: false,
    maxLines: 1,
    fimFormat: "off",
  });
  assert.deepEqual(complete, { status: "unavailable", message });
  const edit = await service.suggestEdit({
    requestId: "e1",
    workspacePath: "/p",
    path: "/p/credentials.json",
    fileName: "credentials.json",
    languageId: "json",
    before: "",
    region: "{}\n",
    after: "",
    cursor: 1,
    recentEdits: [],
  });
  assert.deepEqual(edit, { status: "unavailable", message });
  assert.equal(sent.length, 0);
});
