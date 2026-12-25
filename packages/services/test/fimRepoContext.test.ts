import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { formatFimPrompt, type EditorCompletionRequest } from "@orvlet/shared";
import { createFimRequest } from "../src/editor-completions/fimRequest.js";
import { createEditorCompletionService } from "../src/editor-completions/editorCompletionService.js";

test("the Host admits bounded same-language local context per request, before model egress", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-fim-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "workspace");
  await mkdir(join(root, ".ssh"), { recursive: true });
  const file = (name: string) => join(root, name);
  const secret = "PRIVATE-CONTEXT";
  for (const name of ["main.ts", ".env", "project.key", "secrets.json", ".ssh/config.ts", "../outside.ts", "other.py"]) {
    await writeFile(file(name), secret);
  }
  await writeFile(file("peer.ts"), "a".repeat(768) + "TAIL");
  await writeFile(file("binary.ts"), Buffer.from([97, 0, 98]));
  await symlink(file(".env"), file("alias.ts"));
  await symlink(file("project.key"), file("key.ts"));
  await symlink(file("secrets.json"), file("secrets.ts"));
  await symlink(file("../outside.ts"), file("escaped.ts"));
  await link(file(".env"), file("hard.ts"));
  let prompt = "";
  let privacyFilter = false;
  const host = createEditorCompletionService({
    currentModel: async () => ({ providerId: "local", modelId: "Wisp-2" }),
    describeProvider: () => ({ providerId: "local", name: "Local", local: true, privacyFilter, engine: false,
      keyless: true, apiType: "openai-chat-completions", baseUrl: "http://127.0.0.1:9000/v1" }),
    generateText: async (params) => { prompt = params.prompt; return { text: "ok" }; },
    fetch: async (_url, init) => {
      prompt = JSON.parse(String(init?.body)).prompt;
      return Response.json({ choices: [{ text: "ok" }] });
    },
  });
  const request: EditorCompletionRequest = { workspacePath: root, path: file("main.ts"), fileName: "main.ts",
    languageId: "typescript", requestId: "r", prefix: "prefix", suffix: "suffix", indentUnit: "  ",
    multiline: true, maxLines: 1, fimFormat: "auto" };
  for (const refused of [".env", "alias.ts", "key.ts", "secrets.ts", ".ssh/config.ts", "../outside.ts",
    "escaped.ts", "hard.ts", "missing.ts", "binary.ts", "main.ts", "other.py"]) {
    assert.equal((await host.complete({ ...request, contextPaths: [file(refused), file("peer.ts")] })).status, "ok");
    assert.equal(prompt, formatFimPrompt("prefix", "suffix", "qwen", {
      activeFile: "main.ts", files: [{ name: "peer.ts", text: "a".repeat(768) }],
    }), refused);
  }
  for (const fimFormat of ["deepseek", "starcoder"] as const) {
    await host.complete({ ...request, contextPaths: [file("peer.ts")], fimFormat });
    assert.equal(prompt, formatFimPrompt("prefix", "suffix", fimFormat));
  }
  await assert.rejects(host.complete({ ...request, contextPaths: Array(3).fill(file("peer.ts")) }));
  privacyFilter = true;
  await host.complete({ ...request, contextPaths: [file("peer.ts")] });
  assert.doesNotMatch(prompt, /peer\.ts|aaaa|file_sep/u);
  assert.equal((await host.complete({ ...request, workspaceIdentity: "remote:another", contextPaths: [file("peer.ts")] })).status, "unavailable");
});

test("native FIM keeps a stable anonymous owner and relative target even without sibling candidates", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-structured-fim-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "src"));
  const path = join(root, "src", "main.ts");
  await writeFile(path, "export function main() {}");
  const bodies: { prefix: string; workspace_index: { owner: string; target: string; files: Record<string, string> } }[] = [];
  const complete = createFimRequest(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ choices: [{ text: "ok" }] });
  }, async () => ({ baseUrl: "http://127.0.0.1/v1", headers: {} }), () => {});
  const req: EditorCompletionRequest = { workspacePath: root, path, fileName: "main.ts", languageId: "typescript",
    requestId: "same-doc", prefix: "main(", suffix: ")", indentUnit: "  ", multiline: false, maxLines: 1, fimFormat: "auto" };
  const model = { modelId: "philipjohnbasile/Wisp-2.1-1.5B-Pro-MLX" };
  const provider = { providerId: "native", name: "Local", apiType: "openai-chat-completions", baseUrl: null,
    local: true, keyless: true, privacyFilter: false, engine: true };
  for (const prefix of ["a", "ab"]) {
    await complete({ ...req, prefix }, model, provider, "qwen", new AbortController().signal);
  }
  const first = bodies[0]!.workspace_index;
  assert.match(first.owner, /^[0-9a-f]{64}$/u);
  assert.deepEqual(first, { owner: first.owner, target: "src/main.ts", files: {} });
  assert.deepEqual(bodies[1]!.workspace_index, first);
  assert.deepEqual(bodies.map((body) => body.prefix), ["a", "ab"]);
});
