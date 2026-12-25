// SPDX-License-Identifier: Apache-2.0
// Row 3456 unit & loopback-HTTP tests for tensor-level safetensors delta downloads
// (`planTensorDeltaDownload`) and edit-safe Model Vault Hub refresh (`planEditSafeHubRefresh`).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  downloadSafetensorsWithTensorDelta,
  readLocalSafetensorsTensorHeaders,
} from "../src/model-foundry/hubSafetensorsDelta.js";
import {
  buildHuggingFaceResolveUrl,
  refreshModelVaultFromHub,
} from "../src/model-foundry/hubModelVaultSync.js";

function sha256(buf: Uint8Array | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function buildSafetensors(
  tensors: ReadonlyArray<{ readonly name: string; readonly dtype: "U8" | "F32"; readonly bytes: Buffer }>,
  options: { readonly includeTensorHashesInMetadata?: boolean } = {},
): { readonly fileBytes: Buffer; readonly tensorHashes: Record<string, string> } {
  const headerObj: Record<string, unknown> = {};
  const tensorHashes: Record<string, string> = {};
  let offset = 0;
  for (const t of tensors) {
    const elemSize = t.dtype === "F32" ? 4 : 1;
    assert.equal(t.bytes.byteLength % elemSize, 0);
    const elements = t.bytes.byteLength / elemSize;
    headerObj[t.name] = {
      dtype: t.dtype,
      shape: [elements],
      data_offsets: [offset, offset + t.bytes.byteLength],
    };
    tensorHashes[t.name] = sha256(t.bytes);
    offset += t.bytes.byteLength;
  }
  if (options.includeTensorHashesInMetadata !== false) {
    headerObj.__metadata__ = { tensor_sha256: JSON.stringify(tensorHashes) };
  }
  const headerBytes = Buffer.from(JSON.stringify(headerObj), "utf8");
  const lenPrefix = Buffer.alloc(8);
  lenPrefix.writeBigUInt64LE(BigInt(headerBytes.byteLength), 0);
  const fileBytes = Buffer.concat([lenPrefix, headerBytes, ...tensors.map((t) => t.bytes)]);
  return { fileBytes, tensorHashes };
}

async function startFixtureHubServer(
  files: ReadonlyMap<string, Buffer>,
  options: { readonly supportRanges?: boolean; readonly failRangeAfter?: number } = {},
) {
  const supportRanges = options.supportRanges !== false;
  let rangeRequests = 0;
  let fullRequests = 0;
  let totalWireBytes = 0;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const urlPath = (req.url ?? "").split("?")[0] ?? "";
    const payload = files.get(urlPath);
    if (!payload) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    const rangeHeader = req.headers.range;
    const allowThisRange =
      supportRanges &&
      typeof rangeHeader === "string" &&
      (options.failRangeAfter === undefined || rangeRequests < options.failRangeAfter);

    if (allowThisRange) {
      const match = /^bytes=(\d+)-(\d+)$/iu.exec(rangeHeader.trim());
      if (!match) {
        res.writeHead(416);
        res.end();
        return;
      }
      const start = Number(match[1]);
      const end = Math.min(payload.byteLength - 1, Number(match[2]));
      const slice = payload.subarray(start, end + 1);
      rangeRequests += 1;
      totalWireBytes += slice.byteLength;
      res.writeHead(206, {
        "Content-Type": "application/octet-stream",
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${start}-${end}/${payload.byteLength}`,
        "Content-Length": String(slice.byteLength),
      });
      res.end(slice);
      return;
    }
    fullRequests += 1;
    totalWireBytes += payload.byteLength;
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(payload.byteLength),
    });
    res.end(payload);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Failed to bind fixture server");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    stats: () => ({ rangeRequests, fullRequests, totalWireBytes }),
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test("Row 3456: edit-safe Hub refresh preserves user-edited chat_template.jinja, ignores ._* AppleDouble, and applies >97% tensor-delta download over loopback HTTP", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-hub-delta-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 128 KiB unchanged backbone + 2 KiB changed MTP head -> >98% tensor reuse.
  const backboneBytes = Buffer.alloc(128 * 1024, 0x3a);
  const oldMtpBytes = Buffer.alloc(2 * 1024, 0x11);
  const newMtpBytes = Buffer.alloc(2 * 1024, 0x7f);

  const localWeight = buildSafetensors([
    { name: "model.layers.0.weight", dtype: "U8", bytes: backboneBytes },
    { name: "mtp.head.weight", dtype: "U8", bytes: oldMtpBytes },
  ]);
  const remoteWeight = buildSafetensors([
    { name: "model.layers.0.weight", dtype: "U8", bytes: backboneBytes },
    { name: "mtp.head.weight", dtype: "U8", bytes: newMtpBytes },
  ]);

  const originalTemplate = "{{ messages }}";
  const userEditedTemplate = "{% for m in messages %}CUSTOM:{{ m.content }}{% endfor %}";
  const upstreamTemplate = "{% for m in messages %}UPSTREAM:{{ m.content }}{% endfor %}";
  const oldConfig = JSON.stringify({ vocab_size: 32000, version: 1 });
  const newConfig = JSON.stringify({ vocab_size: 32000, version: 2 });

  await writeFile(join(dir, "model.safetensors"), localWeight.fileBytes);
  await writeFile(join(dir, "chat_template.jinja"), userEditedTemplate, "utf8");
  await writeFile(join(dir, "config.json"), oldConfig, "utf8");
  await writeFile(join(dir, "._model.safetensors"), Buffer.from([0x00, 0x05, 0x16, 0x07]));

  const rev = "a".repeat(40);
  const repo = "orvlet-test/qwen-delta";
  const server = await startFixtureHubServer(
    new Map([
      [`/${repo}/resolve/${rev}/model.safetensors`, remoteWeight.fileBytes],
      [`/${repo}/resolve/${rev}/chat_template.jinja`, Buffer.from(upstreamTemplate, "utf8")],
      [`/${repo}/resolve/${rev}/config.json`, Buffer.from(newConfig, "utf8")],
    ]),
  );
  t.after(() => server.close());

  const result = await refreshModelVaultFromHub({
    modelDir: dir,
    repositoryId: repo,
    revision: rev,
    hubBaseUrl: server.baseUrl,
    baselineHashes: {
      "model.safetensors": sha256(localWeight.fileBytes),
      "chat_template.jinja": sha256(originalTemplate),
      "config.json": sha256(oldConfig),
    },
    remoteFiles: [
      { relativePath: "model.safetensors", sha256: sha256(remoteWeight.fileBytes) },
      { relativePath: "chat_template.jinja", sha256: sha256(upstreamTemplate) },
      { relativePath: "config.json", sha256: sha256(newConfig) },
      { relativePath: "._model.safetensors", sha256: "deadbeef" },
    ],
  });

  assert.equal(result.applied, true);
  assert.deepEqual(result.preservedUserFiles, ["chat_template.jinja"]);
  assert.deepEqual(result.conflictingFiles, []);
  assert.deepEqual(result.refusedIncompleteFiles, []);
  assert.ok(result.ignoredAppleDouble.includes("._model.safetensors"));

  // User-edited chat_template.jinja was preserved verbatim on disk!
  assert.equal(await readFile(join(dir, "chat_template.jinja"), "utf8"), userEditedTemplate);
  // config.json updated atomically!
  assert.equal(await readFile(join(dir, "config.json"), "utf8"), newConfig);

  // model.safetensors used tensor-level Range delta download with >97% savings and exact byte match!
  const weightOutcome = result.updatedFiles.find((f) => f.relativePath === "model.safetensors");
  assert.ok(weightOutcome);
  assert.equal(weightOutcome.strategy, "tensor-delta");
  assert.ok(weightOutcome.savingsPct > 97, `expected >97% savings, got ${weightOutcome.savingsPct}`);
  assert.equal(weightOutcome.bytesReused, backboneBytes.byteLength);
  assert.ok(weightOutcome.bytesDownloaded < 8 * 1024, `expected <8 KiB downloaded, got ${weightOutcome.bytesDownloaded}`);
  assert.deepEqual(await readFile(join(dir, "model.safetensors")), remoteWeight.fileBytes);

  // Verify the loopback server actually served only range requests for the weights!
  const stats = server.stats();
  assert.equal(stats.rangeRequests, 3); // 8-byte len + header + 1 changed tensor range
  assert.equal(stats.fullRequests, 1); // config.json only
  assert.ok(stats.totalWireBytes < 8 * 1024);

  // No leftover .tmp files in modelDir.
  const remaining = await readdir(dir);
  assert.equal(remaining.some((name) => name.endsWith(".tmp")), false);
});

test("Row 3456: downloadSafetensorsWithTensorDelta falls back cleanly to atomic full download when Range requests are unsupported or tensor digests are absent", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-hub-fallback-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const v1 = buildSafetensors([{ name: "w", dtype: "U8", bytes: Buffer.alloc(4096, 0x01) }]);
  const v2 = buildSafetensors([{ name: "w", dtype: "U8", bytes: Buffer.alloc(4096, 0x02) }]);
  const v2NoMeta = buildSafetensors(
    [{ name: "w", dtype: "U8", bytes: Buffer.alloc(4096, 0x03) }],
    { includeTensorHashesInMetadata: false },
  );

  const localFile = join(dir, "model.safetensors");
  await writeFile(localFile, v1.fileBytes);

  // Case 1: Server does not support Range (answers 200 OK).
  const noRangeServer = await startFixtureHubServer(
    new Map([["/model.safetensors", v2.fileBytes]]),
    { supportRanges: false },
  );
  t.after(() => noRangeServer.close());

  const fallback1 = await downloadSafetensorsWithTensorDelta({
    localPath: localFile,
    destinationPath: localFile,
    remoteUrl: `${noRangeServer.baseUrl}/model.safetensors`,
    expectedFileSha256: sha256(v2.fileBytes),
  });
  assert.equal(fallback1.strategy, "full-fallback");
  assert.match(fallback1.fallbackReason ?? "", /HTTP 200/u);
  assert.deepEqual(await readFile(localFile), v2.fileBytes);

  // Case 2: Server supports Range, but remote safetensors lacks per-tensor SHA-256 metadata.
  const noMetaServer = await startFixtureHubServer(
    new Map([["/model.safetensors", v2NoMeta.fileBytes]]),
    { supportRanges: true },
  );
  t.after(() => noMetaServer.close());

  const fallback2 = await downloadSafetensorsWithTensorDelta({
    localPath: localFile,
    destinationPath: localFile,
    remoteUrl: `${noMetaServer.baseUrl}/model.safetensors`,
    expectedFileSha256: sha256(v2NoMeta.fileBytes),
  });
  assert.equal(fallback2.strategy, "full-fallback");
  assert.match(fallback2.fallbackReason ?? "", /per-tensor SHA-256/u);
  assert.deepEqual(await readFile(localFile), v2NoMeta.fileBytes);

  // Case 3: Server drops Range support mid-transfer (2 range calls succeed for header, 3rd returns 200).
  const flakyRangeServer = await startFixtureHubServer(
    new Map([["/model.safetensors", v2.fileBytes]]),
    { supportRanges: true, failRangeAfter: 2 },
  );
  t.after(() => flakyRangeServer.close());

  const fallback3 = await downloadSafetensorsWithTensorDelta({
    localPath: localFile,
    destinationPath: localFile,
    remoteUrl: `${flakyRangeServer.baseUrl}/model.safetensors`,
    expectedFileSha256: sha256(v2.fileBytes),
  });
  assert.equal(fallback3.strategy, "full-fallback");
  assert.deepEqual(await readFile(localFile), v2.fileBytes);
});

test("Row 3456: edit-safe Hub refresh refuses incomplete PLE/ngram tables and conflicting non-template user edits without touching disk or network", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-hub-refuse-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const localConfig = '{"edited_by_user":true}';
  await writeFile(join(dir, "config.json"), localConfig, "utf8");
  let fetchCalls = 0;
  const trackingFetch: typeof fetch = async () => {
    fetchCalls += 1;
    throw new Error("Network must not be called when refresh plan is refused.");
  };

  const refused = await refreshModelVaultFromHub({
    modelDir: dir,
    repositoryId: "orvlet-test/ple-model",
    revision: "b".repeat(40),
    fetchImpl: trackingFetch,
    baselineHashes: {
      "config.json": sha256('{"edited_by_user":false}'),
    },
    remoteFiles: [
      { relativePath: "config.json", sha256: sha256('{"upstream":true}') },
      { relativePath: "ngram-table.safetensors", sha256: sha256("partial"), complete: false },
    ],
  });

  assert.equal(refused.applied, false);
  assert.deepEqual(refused.conflictingFiles, ["config.json"]);
  assert.deepEqual(refused.refusedIncompleteFiles, ["ngram-table.safetensors"]);
  assert.equal(fetchCalls, 0);
  assert.equal(await readFile(join(dir, "config.json"), "utf8"), localConfig);
});

test("Row 3456: corrupted range payload fails integrity verification without overwriting local checkpoint, and invalid paths are rejected", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-hub-corrupt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const local = buildSafetensors([{ name: "w", dtype: "U8", bytes: Buffer.alloc(1024, 0x11) }]);
  const remote = buildSafetensors([{ name: "w", dtype: "U8", bytes: Buffer.alloc(1024, 0x22) }]);
  const localPath = join(dir, "model.safetensors");
  await writeFile(localPath, local.fileBytes);

  // Tamper the tensor body byte after building header/hash so server serves corrupted range data.
  const corrupted = Buffer.from(remote.fileBytes);
  corrupted[corrupted.byteLength - 1] ^= 0xff;
  const server = await startFixtureHubServer(new Map([["/model.safetensors", corrupted]]));
  t.after(() => server.close());

  await assert.rejects(
    downloadSafetensorsWithTensorDelta({
      localPath,
      destinationPath: localPath,
      remoteUrl: `${server.baseUrl}/model.safetensors`,
    }),
    /SHA-256 mismatch/u,
  );
  // Original checkpoint must remain byte-identical and no temp files leaked.
  assert.deepEqual(await readFile(localPath), local.fileBytes);
  assert.equal((await readdir(dir)).some((n) => n.endsWith(".tmp")), false);

  // AppleDouble and path-traversal guards.
  await assert.rejects(
    readLocalSafetensorsTensorHeaders(join(dir, "._model.safetensors")),
    /AppleDouble/u,
  );
  assert.throws(
    () => buildHuggingFaceResolveUrl("org/repo", "main", "../secret.txt"),
    /Unsafe model relative path/u,
  );
});
