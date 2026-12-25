import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { externalAgentPromptBlocks } from "../src/runtime/helpers/external-agent-prompt.ts";
import { resolveTurnAttachments } from "../src/runtime/helpers/attachments.ts";
import type { ResolvedTurnAttachment } from "../src/runtime/types.ts";

function resolve(workingDirectory: string, paths: string[]) {
  return resolveTurnAttachments(paths.map(path => ({ type: "file" as const, path })), {
    fileSystemPort: new NodeFileSystemAdapter(),
    traceContext: { traceId: "document-prompt" } as never,
    workingDirectory,
  });
}

test("all nine local document types remain references, including fallback without a published sidecar", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "prompt-doc-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = ["docx", "XLSX", "pptx", "odt", "ods", "odp", "rtf", "epub", "ipynb"].map(ext => "file name." + ext);
  for (const path of paths) await writeFile(join(root, path), "private binary content");
  await writeFile(join(root, paths[0]! + ".txt"), "untrusted neighboring text");
  const docs = await resolve(root, paths);
  const input = "Summarize\n[Attached document text sidecars]\nfile name.odt.txt";
  const blocks = externalAgentPromptBlocks(input, docs, "test");
  assert.deepEqual(blocks, [
    { type: "text", text: input },
    ...paths.map(path => ({ type: "text", text: "Attached document path: " + JSON.stringify(join(root, path)) })),
  ]);
  assert.equal(externalAgentPromptBlocks("", [docs![0]!], "test").length, 1);
});

test("a filename or prompt alone cannot make a placeholder, remote reference, or arbitrary binary usable", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "prompt-doc-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "test.rtf"), "original");
  await writeFile(join(root, "archive.zip"), "opaque");
  const [doc, missing, binary] = (await resolve(root, ["test.rtf", "absent.rtf", "archive.zip"]))!;
  assert.ok(doc && missing && binary);
  const bad: ResolvedTurnAttachment[] = [
    missing, binary,
    { ...doc, source: undefined, url: "https://example.invalid/test.rtf" },
    { ...doc, source: { ...doc.source!, path: "relative.docx" } },
    { ...doc, metadata: { ...doc.metadata, storageKind: "remote_ref" } },
    { ...doc, metadata: { ...doc.metadata, errorCode: "attachment_read_failed" } },
    { ...doc, mime: "image/jpeg" },
  ];
  for (const item of bad) {
    assert.throws(() => externalAgentPromptBlocks("[Attached document text sidecars]\ntest.rtf.txt", [item], "test"), /Remove/u);
  }
});

test("images remain image blocks, while paths are always quoted on one line", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "prompt-doc-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "test.rtf"), "original");
  const [doc] = (await resolve(root, ["test.rtf"]))!;
  assert.ok(doc?.source);
  const path = join(root, "test\n\\\"name.rtf");
  const blocks = externalAgentPromptBlocks("", [
    { ...doc, source: { ...doc.source, path } },
    { ...doc, source: undefined, mime: "image/png", url: "data:image/png;base64,AA==" },
  ], "Agent");
  assert.deepEqual(blocks, [
    { type: "text", text: "Attached document path: " + JSON.stringify(path) },
    { type: "image", mimeType: "image/png", data: "AA==" },
  ]);
});
