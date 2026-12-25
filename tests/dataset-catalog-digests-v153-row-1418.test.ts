import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { DatasetCatalogDownload } from "../packages/shared/src/train-and-export/datasetCatalogV153Row1418.ts";
import { DatasetCatalogServiceV153Row1418 } from "../packages/desktop/src/main/training/datasetCatalogV153Row1418.ts";
import { downloadIdentity } from "../packages/desktop/src/main/training/datasetCatalogV153Row1418Storage.ts";

// Row 1418: sizes and digests come from the provider's file tree of the pinned commit, every finished
// download and whole-file preview is bound to them, and a digest-bound partial may resume (or restart
// cleanly) even when the provider sends no HTTP validator.

const commit = "1".repeat(40);
const jsonl = '{"text":"alpha","label":1}\n{"text":"beta","label":2}\n';
const bytes = Buffer.from(jsonl);
const sha256 = createHash("sha256").update(bytes).digest("hex");
const gitBlob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

function json(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", ...headers } });
}

async function settle(service: DatasetCatalogServiceV153Row1418, id: string): Promise<DatasetCatalogDownload> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const listed = await service.handle({ op: "listDatasetDownloads" });
    if (listed.op !== "listDatasetDownloads") throw new Error("Expected a download list.");
    const record = listed.downloads.find((entry) => entry.id === id);
    if (record && record.status !== "downloading") return record;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("The download did not settle.");
}

function huggingFace(options: { blob: string; onFile?: (init?: RequestInit) => Response }) {
  const requests: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    requests.push(url);
    if (url === "https://huggingface.co/api/datasets/owner/data/revision/main" || url === `https://huggingface.co/api/datasets/owner/data/revision/${commit}`) {
      return json({ id: "owner/data", sha: commit, siblings: [{ rfilename: "README.md" }, { rfilename: "train.jsonl" }] });
    }
    if (url === `https://huggingface.co/api/datasets/owner/data/tree/${commit}?recursive=true`) {
      return json([{ type: "file", path: "README.md", size: 10, oid: "2".repeat(40) }], { link: `<https://huggingface.co/api/datasets/owner/data/tree/${commit}?recursive=true&cursor=page2>; rel="next"` });
    }
    if (url === `https://huggingface.co/api/datasets/owner/data/tree/${commit}?recursive=true&cursor=page2`) {
      return json([{ type: "file", path: "train.jsonl", size: bytes.length, oid: options.blob }]);
    }
    if (url === `https://huggingface.co/datasets/owner/data/resolve/${commit}/train.jsonl`) {
      return options.onFile?.(init) ?? new Response(bytes, { status: 200, headers: { "content-length": String(bytes.length), etag: `"${options.blob}"` } });
    }
    throw new Error(`Unexpected provider request: ${url}`);
  };
  return { fetcher, requests };
}

test("Hugging Face sizes and git object ids come from every page of the pinned commit's tree", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-catalog-tree-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const { fetcher, requests } = huggingFace({ blob: gitBlob });
  const service = new DatasetCatalogServiceV153Row1418({ root, async createNetwork() { return { fetch: fetcher }; } });
  t.after(() => service.dispose());
  const result = await service.handle({ op: "inspectDatasetRevision", provider: "huggingface", repoId: "owner/data", revision: "main" });
  if (result.op !== "inspectDatasetRevision") throw new Error("Expected an inspection.");
  const file = result.inspection.files.find((entry) => entry.path === "train.jsonl");
  assert.deepEqual(file, { path: "train.jsonl", sizeBytes: bytes.length, gitBlobSHA1: gitBlob, config: "default", split: "train" });
  assert.ok(requests.some((url) => url.endsWith("cursor=page2")), "the second tree page was followed");

  const preview = await service.handle({ op: "previewDatasetSplit", provider: "huggingface", repoId: "owner/data", revision: commit, config: "default", split: "train", filePath: "train.jsonl" });
  if (preview.op !== "previewDatasetSplit") throw new Error("Expected a preview.");
  assert.deepEqual(preview.preview.columns, [{ name: "text", type: "string" }, { name: "label", type: "number" }]);

  const started = await service.handle({ op: "downloadDatasetFile", provider: "huggingface", repoId: "owner/data", revision: commit, config: "default", split: "train", filePath: "train.jsonl" });
  if (started.op !== "downloadDatasetFile") throw new Error("Expected a download.");
  assert.equal(started.download.expectedGitBlobSHA1, gitBlob);
  const done = await settle(service, started.download.id);
  assert.equal(done.status, "completed");
  assert.equal(done.sha256, sha256);
});

test("a download or whole-file preview whose bytes differ from the pinned git object id is never accepted", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-catalog-blob-mismatch-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const { fetcher } = huggingFace({ blob: "3".repeat(40) });
  const service = new DatasetCatalogServiceV153Row1418({ root, async createNetwork() { return { fetch: fetcher }; } });
  t.after(() => service.dispose());
  await assert.rejects(
    service.handle({ op: "previewDatasetSplit", provider: "huggingface", repoId: "owner/data", revision: commit, config: "default", split: "train", filePath: "train.jsonl" }),
    /pinned git object id/u,
  );
  const started = await service.handle({ op: "downloadDatasetFile", provider: "huggingface", repoId: "owner/data", revision: commit, config: "default", split: "train", filePath: "train.jsonl" });
  if (started.op !== "downloadDatasetFile") throw new Error("Expected a download.");
  const done = await settle(service, started.download.id);
  assert.equal(done.status, "stale");
  assert.equal(done.localPath, undefined);
  assert.match(done.error ?? "", /git object id/u);
});

function modelScope(options: { treeShortId?: string; onFile: (init?: RequestInit) => Response }) {
  const fileRequests: Headers[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/v1/datasets/org/data") return json({ Code: 200, Data: { Id: 1, Name: "data", License: "Apache License 2.0" } });
    if (url.pathname === "/api/v1/datasets/org/data/commits") return json({ Code: 200, Data: { Commit: [{ Id: commit }] } });
    if (url.pathname === "/api/v1/datasets/org/data/repo/tree") {
      assert.equal(url.searchParams.get("Revision"), commit);
      return json({ Code: 200, Data: { Files: [{ Path: "train.jsonl", Type: "blob", Size: bytes.length, Sha256: sha256 }], LatestCommitter: { ShortId: options.treeShortId ?? commit.slice(0, 8) } } });
    }
    if (url.pathname === "/api/v1/datasets/org/data/repo") {
      assert.equal(url.searchParams.get("Revision"), commit);
      fileRequests.push(new Headers(init?.headers));
      return options.onFile(init);
    }
    throw new Error(`Unexpected ModelScope request: ${url}`);
  };
  return { fetcher, fileRequests };
}

const msRequest = { op: "downloadDatasetFile" as const, provider: "modelscope" as const, repoId: "org/data", revision: commit, config: "default", split: "train", filePath: "train.jsonl" };

async function seedPartial(root: string, partialBytes: number): Promise<string> {
  const id = downloadIdentity("modelscope", "org/data", commit, "train.jsonl");
  const directory = join(root, "downloads");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, `${id}.partial`), bytes.subarray(0, partialBytes), { mode: 0o600 });
  await writeFile(join(directory, "downloads.json"), JSON.stringify([{
    id, provider: "modelscope", repoId: "org/data", revision: commit, config: "default", split: "train", filePath: "train.jsonl",
    expectedBytes: bytes.length, expectedSHA256: sha256, receivedBytes: partialBytes, status: "failed", error: "interrupted", updatedAt: 1,
  }]), { mode: 0o600 });
  return id;
}

test("a digest-bound partial without an HTTP validator restarts cleanly when the provider ignores Range", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-catalog-ms-restart-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const id = await seedPartial(root, 9);
  const { fetcher, fileRequests } = modelScope({ onFile: () => new Response(bytes, { status: 200, headers: { "content-length": String(bytes.length) } }) });
  const service = new DatasetCatalogServiceV153Row1418({ root, async createNetwork() { return { fetch: fetcher }; } });
  t.after(() => service.dispose());
  const restored = await service.handle({ op: "listDatasetDownloads" });
  if (restored.op !== "listDatasetDownloads") throw new Error("Expected a list.");
  assert.equal(restored.downloads[0]?.receivedBytes, 9);
  await service.handle(msRequest);
  const done = await settle(service, id);
  assert.equal(done.status, "completed");
  assert.equal(done.sha256, sha256);
  assert.equal(fileRequests[0]?.get("range"), "bytes=9-");
  assert.equal(fileRequests[0]?.get("if-range"), null, "no invented validator is sent");
  assert.equal(fileRequests[0]?.get("accept-encoding"), "identity", "ranges and validators describe the stored bytes, not a compressed encoding");
});

test("a digest-bound partial resumes from its byte range when the provider honours Range", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-catalog-ms-resume-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const id = await seedPartial(root, 9);
  const { fetcher } = modelScope({ onFile: () => new Response(bytes.subarray(9), { status: 206, headers: { "content-length": String(bytes.length - 9), "content-range": `bytes 9-${bytes.length - 1}/${bytes.length}` } }) });
  const service = new DatasetCatalogServiceV153Row1418({ root, async createNetwork() { return { fetch: fetcher }; } });
  t.after(() => service.dispose());
  await service.handle(msRequest);
  const done = await settle(service, id);
  assert.equal(done.status, "completed");
  assert.equal(done.sha256, sha256);
});

test("resumed bytes that do not reproduce the pinned digest are marked stale and never published", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-catalog-ms-corrupt-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const id = await seedPartial(root, 9);
  const wrong = Buffer.from(bytes.subarray(9));
  wrong[0] = wrong[0]! ^ 0xff;
  const { fetcher } = modelScope({ onFile: () => new Response(wrong, { status: 206, headers: { "content-length": String(wrong.length), "content-range": `bytes 9-${bytes.length - 1}/${bytes.length}` } }) });
  const service = new DatasetCatalogServiceV153Row1418({ root, async createNetwork() { return { fetch: fetcher }; } });
  t.after(() => service.dispose());
  await service.handle(msRequest);
  const done = await settle(service, id);
  assert.equal(done.status, "stale");
  assert.equal(done.localPath, undefined);
});

test("a ModelScope tree reported for a different commit is rejected", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-catalog-ms-tree-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const { fetcher } = modelScope({ treeShortId: "deadbeef", onFile: () => new Response("") });
  const service = new DatasetCatalogServiceV153Row1418({ root, async createNetwork() { return { fetch: fetcher }; } });
  t.after(() => service.dispose());
  await assert.rejects(service.handle({ op: "inspectDatasetRevision", provider: "modelscope", repoId: "org/data", revision: "master" }), /different commit/u);
});
