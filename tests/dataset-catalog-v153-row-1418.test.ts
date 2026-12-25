import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { datasetCatalogRequestSchema } from "../packages/shared/src/train-and-export/datasetCatalogV153Row1418.ts";
import { DatasetCatalogServiceV153Row1418 } from "../packages/desktop/src/main/training/datasetCatalogV153Row1418.ts";
import { fetchProvider } from "../packages/desktop/src/main/training/datasetCatalogV153Row1418Providers.ts";

const commit = "a".repeat(40);
const csv = "text\nalpha\nbeta\n";
const sha256 = createHash("sha256").update(csv).digest("hex");
const metadata = { id: "owner/data", sha: commit, cardData: { license: "mit" }, siblings: [{ rfilename: "data/train.csv" }] };
const tree = [{ type: "directory", path: "data", size: 0, oid: "d".repeat(40) }, { type: "file", path: "data/train.csv", size: Buffer.byteLength(csv), oid: "e".repeat(40), lfs: { oid: sha256, size: Buffer.byteLength(csv) } }];
const treeURL = `https://huggingface.co/api/datasets/owner/data/tree/${commit}?recursive=true`;
const revisionURL = `https://huggingface.co/api/datasets/owner/data/revision/main`;
const immutableRevisionURL = `https://huggingface.co/api/datasets/owner/data/revision/${commit}`;
const fileURL = `https://huggingface.co/datasets/owner/data/resolve/${commit}/data/train.csv`;

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function offlineService(root: string, fetcher: typeof fetch) {
  let networkCreations = 0;
  const service = new DatasetCatalogServiceV153Row1418({
    root,
    isOffline: () => true,
    async createNetwork() { networkCreations += 1; return { fetch: fetcher }; },
  });
  return { service, networkCreations: () => networkCreations };
}

test("catalog IPC is strict and rejects mutable preview revisions", () => {
  assert.equal(datasetCatalogRequestSchema.safeParse({ op: "searchDatasets", provider: "huggingface", query: "text", accessToken: "never" }).success, false);
  assert.equal(datasetCatalogRequestSchema.safeParse({ op: "previewDatasetSplit", provider: "huggingface", repoId: "owner/data", revision: "main", config: "default", split: "train", filePath: "data/train.csv" }).success, false);
  assert.equal(datasetCatalogRequestSchema.safeParse({ op: "previewDatasetSplit", provider: "huggingface", repoId: "owner/data", revision: commit, config: "default", split: "train", filePath: "../private.csv" }).success, false);
});

test("Hugging Face search filters gated repositories and preview reads only the resolved commit", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-catalog-search-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const requests: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    requests.push(`${init?.method ?? "GET"} ${url}${init?.headers && "Range" in init.headers ? ` range=${init.headers.Range}` : ""}`);
    if (url.includes("/api/datasets?")) return json([{ id: "owner/data", downloads: 10, cardData: { license: "mit" } }, { id: "private/data", private: true }]);
    if (url === revisionURL || url === immutableRevisionURL) return json(metadata);
    if (url === treeURL) return json(tree);
    if (url === fileURL) return new Response(csv, { status: 206, headers: { "content-type": "text/csv", "content-length": String(Buffer.byteLength(csv)), "content-range": `bytes 0-${Buffer.byteLength(csv) - 1}/${Buffer.byteLength(csv)}` } });
    throw new Error(`Unexpected provider request: ${url}`);
  };
  const service = new DatasetCatalogServiceV153Row1418({ root, async createNetwork() { return { fetch: fetcher }; } });
  t.after(() => service.dispose());

  const search = await service.handle({ op: "searchDatasets", provider: "huggingface", query: "text" });
  assert.equal(search.op, "searchDatasets");
  if (search.op !== "searchDatasets") throw new Error("Expected search result.");
  assert.deepEqual(search.items.map((item) => item.repoId), ["owner/data"]);
  assert.match(requests[0]!, /limit=20/u);

  const inspection = await service.handle({ op: "inspectDatasetRevision", provider: "huggingface", repoId: "owner/data", revision: "main" });
  assert.equal(inspection.op, "inspectDatasetRevision");
  if (inspection.op !== "inspectDatasetRevision") throw new Error("Expected inspection result.");
  assert.equal(inspection.inspection.revision, commit);
  assert.equal(inspection.inspection.license, "mit");
  assert.deepEqual(inspection.inspection.configs.map((config) => [config.name, config.splits.map((split) => split.name)]), [["default", ["train"]]]);

  const preview = await service.handle({ op: "previewDatasetSplit", provider: "huggingface", repoId: "owner/data", revision: commit, config: "default", split: "train", filePath: "data/train.csv" });
  assert.equal(preview.op, "previewDatasetSplit");
  if (preview.op !== "previewDatasetSplit") throw new Error("Expected preview result.");
  assert.deepEqual(preview.preview.columns.map((column) => column.name), ["text"]);
  assert.equal(preview.preview.rows[0]?.text, "alpha");
  assert.ok(requests.some((entry) => entry.includes(`/resolve/${commit}/data/train.csv`)), "preview must use the resolved immutable commit");
});

test("offline mode stops public catalog requests before constructing a network client", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-catalog-offline-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const { service, networkCreations } = offlineService(root, async () => { throw new Error("network must not be called"); });
  t.after(() => service.dispose());
  await assert.rejects(service.handle({ op: "searchDatasets", provider: "huggingface", query: "text" }), /offline/u);
  assert.equal(networkCreations(), 0);
});

test("public-only errors, oversized metadata, redirects, and a changed immutable revision fail closed", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-catalog-errors-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const gated = new DatasetCatalogServiceV153Row1418({ root: join(root, "gated"), async createNetwork() { return { fetch: async () => new Response("", { status: 401 }) }; } });
  t.after(() => gated.dispose());
  await assert.rejects(gated.handle({ op: "searchDatasets", provider: "huggingface", query: "private" }), /public datasets only/u);

  const oversized = new DatasetCatalogServiceV153Row1418({ root: join(root, "large"), async createNetwork() { return { fetch: async () => new Response("{}", { status: 200, headers: { "content-length": String(2 * 1024 * 1024 + 1) } }) }; } });
  t.after(() => oversized.dispose());
  await assert.rejects(oversized.handle({ op: "searchDatasets", provider: "huggingface", query: "text" }), /exceeds the allowed size/u);

  let requests = 0;
  await assert.rejects(fetchProvider(async () => { requests += 1; return new Response("", { status: 302, headers: { location: "https://outside.invalid/file" } }); }, "huggingface", "https://huggingface.co/datasets/owner/data/file.csv"), /unsupported download host/u);
  assert.equal(requests, 1, "an untrusted redirect target is never requested");

  const changedCommit = new DatasetCatalogServiceV153Row1418({ root: join(root, "changed"), async createNetwork() { return { fetch: async () => json({ ...metadata, sha: "c".repeat(40) }) }; } });
  t.after(() => changedCommit.dispose());
  await assert.rejects(changedCommit.handle({ op: "inspectDatasetRevision", provider: "huggingface", repoId: "owner/data", revision: commit }), /different commit/u);
});

test("ModelScope resolves the ref through its commit log and lists the tree of that commit", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-catalog-modelscope-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const requests: string[] = [];
  const modelscopeCommit = "b".repeat(40);
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input));
    requests.push(url.toString());
    if (url.pathname === "/openapi/v1/datasets") return json({ data: { datasets: [{ id: "org/data", downloads: 22, license: "Apache-2.0" }] } });
    if (url.pathname === "/api/v1/datasets/org/data") return json({ Code: 200, Data: { Path: "org/data", License: "Apache-2.0" } });
    if (url.pathname === "/api/v1/datasets/org/data/commits") {
      assert.equal(url.searchParams.get("Ref"), "master");
      return json({ Code: 200, Data: { Commit: [{ Id: modelscopeCommit, ShortId: modelscopeCommit.slice(0, 8) }] } });
    }
    if (url.pathname === "/api/v1/datasets/org/data/repo/tree") return json({ Code: 200, Data: { Files: [{ Path: "data/train.jsonl", Size: 24, Type: "blob", Sha256: "f".repeat(64) }], LatestCommitter: { ShortId: modelscopeCommit.slice(0, 8) } } });
    throw new Error(`Unexpected ModelScope request: ${url}`);
  };
  const service = new DatasetCatalogServiceV153Row1418({ root, async createNetwork() { return { fetch: fetcher }; } });
  t.after(() => service.dispose());
  const search = await service.handle({ op: "searchDatasets", provider: "modelscope", query: "dialogue" });
  assert.equal(search.op, "searchDatasets");
  if (search.op !== "searchDatasets") throw new Error("Expected ModelScope search.");
  assert.equal(search.items[0]?.repoId, "org/data");
  assert.ok(requests.some((url) => url.includes("/openapi/v1/datasets?") && url.includes("search=dialogue")));
  const result = await service.handle({ op: "inspectDatasetRevision", provider: "modelscope", repoId: "org/data", revision: "master" });
  assert.equal(result.op, "inspectDatasetRevision");
  if (result.op !== "inspectDatasetRevision") throw new Error("Expected ModelScope inspection.");
  assert.equal(result.inspection.revision, modelscopeCommit);
  assert.equal(result.inspection.license, "Apache-2.0");
  assert.equal(result.inspection.configs[0]?.splits[0]?.files[0], "data/train.jsonl");
  assert.equal(result.inspection.files[0]?.sha256, "f".repeat(64));
  assert.ok(requests.some((url) => url.includes("/repo/tree?") && url.includes(`Revision=${modelscopeCommit}`)));
  assert.ok(requests.every((url) => !url.includes("/repo/files")));
});

test("selected files download to durable local storage, verify their digest, and remain locally previewable after restart", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-catalog-download-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url === revisionURL || url === immutableRevisionURL) return json(metadata);
    if (url === treeURL) return json(tree);
    if (url === fileURL) return new Response(csv, { status: 200, headers: { "content-length": String(Buffer.byteLength(csv)), etag: '"dataset-v1"' } });
    throw new Error(`Unexpected provider request: ${url}`);
  };
  const createNetwork = async () => ({ fetch: fetcher });
  const service = new DatasetCatalogServiceV153Row1418({ root, createNetwork });
  t.after(() => service.dispose());
  const started = await service.handle({ op: "downloadDatasetFile", provider: "huggingface", repoId: "owner/data", revision: commit, config: "default", split: "train", filePath: "data/train.csv" });
  assert.equal(started.op, "downloadDatasetFile");
  if (started.op !== "downloadDatasetFile") throw new Error("Expected download result.");
  assert.equal(started.download.status, "downloading");

  let record = started.download;
  for (let attempt = 0; attempt < 300 && record.status === "downloading"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const listed = await service.handle({ op: "listDatasetDownloads" });
    if (listed.op === "listDatasetDownloads") record = listed.downloads[0] ?? record;
  }
  assert.equal(record.status, "completed");
  assert.equal(record.sha256, sha256);
  assert.ok(record.localPath);
  assert.equal(await readFile(record.localPath!, "utf8"), csv);

  await service.dispose();
  const restarted = new DatasetCatalogServiceV153Row1418({ root, createNetwork: async () => { throw new Error("completed local preview must not use network"); } });
  t.after(() => restarted.dispose());
  const persisted = await restarted.handle({ op: "listDatasetDownloads" });
  assert.equal(persisted.op, "listDatasetDownloads");
  if (persisted.op !== "listDatasetDownloads") throw new Error("Expected restored download list.");
  assert.equal(persisted.downloads[0]?.status, "completed");
  const preview = await restarted.handle({ op: "previewDatasetSplit", provider: "huggingface", repoId: "owner/data", revision: commit, config: "default", split: "train", filePath: "data/train.csv" });
  assert.equal(preview.op, "previewDatasetSplit");
  if (preview.op !== "previewDatasetSplit") throw new Error("Expected offline local preview.");
  assert.equal(preview.preview.rows[1]?.text, "beta");

  await writeFile(record.localPath!, "modified after completion");
  await assert.rejects(restarted.handle({ op: "verifyDatasetDownload", downloadId: record.id }), /changed or is missing/u);
  const rejected = await restarted.handle({ op: "listDatasetDownloads" });
  assert.equal(rejected.op, "listDatasetDownloads");
  if (rejected.op === "listDatasetDownloads") assert.equal(rejected.downloads[0]?.status, "failed", "changed files must not remain eligible for handoff");
});

test("a truncated selected-file transfer resumes from the saved local byte range", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-catalog-resume-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const bytes = Buffer.from(csv);
  const firstChunk = 4;
  let fileRequests = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === revisionURL || url === immutableRevisionURL) return json(metadata);
    if (url === treeURL) return json(tree);
    if (url === fileURL) {
      fileRequests += 1;
      if (fileRequests === 1) return new Response(bytes.subarray(0, firstChunk), { status: 200, headers: { "content-length": String(bytes.length), etag: '"dataset-v1"' } });
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("range"), `bytes=${firstChunk}-`);
      assert.equal(headers.get("if-range"), '"dataset-v1"');
      return new Response(bytes.subarray(firstChunk), { status: 206, headers: {
        "content-length": String(bytes.length - firstChunk),
        "content-range": `bytes ${firstChunk}-${bytes.length - 1}/${bytes.length}`,
        etag: '"dataset-v1"',
      } });
    }
    throw new Error(`Unexpected provider request: ${url}`);
  };
  const service = new DatasetCatalogServiceV153Row1418({ root, async createNetwork() { return { fetch: fetcher }; } });
  t.after(() => service.dispose());
  const request = { op: "downloadDatasetFile" as const, provider: "huggingface" as const, repoId: "owner/data", revision: commit, config: "default", split: "train", filePath: "data/train.csv" };
  const started = await service.handle(request);
  assert.equal(started.op, "downloadDatasetFile");
  if (started.op !== "downloadDatasetFile") throw new Error("Expected download result.");
  let record = started.download;
  for (let attempt = 0; attempt < 300 && record.status === "downloading"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const listed = await service.handle({ op: "listDatasetDownloads" });
    if (listed.op === "listDatasetDownloads") record = listed.downloads[0] ?? record;
  }
  assert.equal(record.status, "failed");
  assert.match(record.error ?? "", /Resume the selected file/u);
  assert.equal(record.receivedBytes, firstChunk, "a failed record reports the bytes kept for resume");

  const resumed = await service.handle(request);
  assert.equal(resumed.op, "downloadDatasetFile");
  if (resumed.op !== "downloadDatasetFile") throw new Error("Expected resumed download result.");
  for (let attempt = 0; attempt < 300 && resumed.download.status === "downloading"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const listed = await service.handle({ op: "listDatasetDownloads" });
    if (listed.op === "listDatasetDownloads" && listed.downloads[0]?.status === "completed") break;
  }
  const completed = await service.handle({ op: "listDatasetDownloads" });
  assert.equal(completed.op, "listDatasetDownloads");
  if (completed.op !== "listDatasetDownloads") throw new Error("Expected completed download list.");
  assert.equal(completed.downloads[0]?.status, "completed");
  assert.equal(completed.downloads[0]?.sha256, sha256);
  assert.equal(fileRequests, 2);
});

test("Retry right after a failed transfer starts a new transfer while the old one is still closing its network", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-catalog-retry-race-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const bytes = Buffer.from(csv);
  const firstChunk = 4;
  let fileRequests = 0;
  let releaseFirstTransferNetwork!: () => void;
  const firstTransferNetworkClosed = new Promise<void>((resolve) => { releaseFirstTransferNetwork = resolve; });
  t.after(() => releaseFirstTransferNetwork());
  const createNetwork = async () => {
    let servedFirstFileRequest = false;
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === revisionURL || url === immutableRevisionURL) return json(metadata);
      if (url === treeURL) return json(tree);
      if (url === fileURL) {
        fileRequests += 1;
        if (fileRequests === 1) {
          servedFirstFileRequest = true;
          return new Response(bytes.subarray(0, firstChunk), { status: 200, headers: { "content-length": String(bytes.length), etag: '"dataset-v1"' } });
        }
        assert.equal(new Headers(init?.headers).get("range"), `bytes=${firstChunk}-`);
        return new Response(bytes.subarray(firstChunk), { status: 206, headers: {
          "content-length": String(bytes.length - firstChunk),
          "content-range": `bytes ${firstChunk}-${bytes.length - 1}/${bytes.length}`,
          etag: '"dataset-v1"',
        } });
      }
      throw new Error(`Unexpected provider request: ${url}`);
    };
    // The first transfer's network stays open after it publishes its failure, which holds open the
    // window in which a user's Retry used to be swallowed by the still-registered old transfer.
    return { fetch: fetcher, async disposeAndWait() { if (servedFirstFileRequest) await firstTransferNetworkClosed; } };
  };
  const service = new DatasetCatalogServiceV153Row1418({ root, createNetwork });
  t.after(() => service.dispose());
  const request = { op: "downloadDatasetFile" as const, provider: "huggingface" as const, repoId: "owner/data", revision: commit, config: "default", split: "train", filePath: "data/train.csv" };
  await service.handle(request);
  let record: { status: string } | undefined;
  for (let attempt = 0; attempt < 300 && record?.status !== "failed"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const listed = await service.handle({ op: "listDatasetDownloads" });
    if (listed.op === "listDatasetDownloads") record = listed.downloads[0];
  }
  assert.equal(record?.status, "failed");

  // Retry must wait for the old transfer to finish closing instead of returning its failed record.
  // The old network closes well after Retry reaches the service.
  setTimeout(releaseFirstTransferNetwork, 300);
  const retried = await service.handle(request);
  assert.equal(retried.op, "downloadDatasetFile");
  if (retried.op !== "downloadDatasetFile") throw new Error("Expected retried download result.");
  assert.equal(retried.download.status, "downloading", "Retry starts a new transfer");
  let finalStatus: string | undefined;
  for (let attempt = 0; attempt < 300 && finalStatus !== "completed"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const listed = await service.handle({ op: "listDatasetDownloads" });
    if (listed.op === "listDatasetDownloads") finalStatus = listed.downloads[0]?.status;
  }
  assert.equal(finalStatus, "completed");
  assert.equal(fileRequests, 2);
});

test("a selected file with a revision checksum mismatch remains stale and cannot be handed off", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-catalog-checksum-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const wrongTree = [{ ...tree[1]!, lfs: { oid: "c".repeat(64), size: Buffer.byteLength(csv) } }];
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url === revisionURL || url === immutableRevisionURL) return json(metadata);
    if (url === treeURL) return json(wrongTree);
    if (url === fileURL) return new Response(csv, { status: 200, headers: { "content-length": String(Buffer.byteLength(csv)) } });
    throw new Error(`Unexpected provider request: ${url}`);
  };
  const service = new DatasetCatalogServiceV153Row1418({ root, async createNetwork() { return { fetch: fetcher }; } });
  t.after(() => service.dispose());
  const started = await service.handle({ op: "downloadDatasetFile", provider: "huggingface", repoId: "owner/data", revision: commit, config: "default", split: "train", filePath: "data/train.csv" });
  assert.equal(started.op, "downloadDatasetFile");
  if (started.op !== "downloadDatasetFile") throw new Error("Expected download result.");
  let status = started.download.status;
  for (let attempt = 0; attempt < 300 && status === "downloading"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const listed = await service.handle({ op: "listDatasetDownloads" });
    if (listed.op === "listDatasetDownloads") status = listed.downloads[0]?.status ?? status;
  }
  assert.equal(status, "stale");
  const list = await service.handle({ op: "listDatasetDownloads" });
  assert.equal(list.op, "listDatasetDownloads");
  if (list.op !== "listDatasetDownloads") throw new Error("Expected stale download record.");
  assert.equal(list.downloads[0]?.localPath, undefined);
  await assert.rejects(service.handle({ op: "verifyDatasetDownload", downloadId: started.download.id }), /Only a completed local dataset download/u);
});

test("duplicate requests share one transfer; pausing survives restart and resumes on an explicit retry", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-catalog-pause-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  let transferCount = 0;
  let fileStartedResolve: (() => void) | undefined;
  const fileStarted = new Promise<void>((resolve) => { fileStartedResolve = resolve; });
  const stalledFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === revisionURL || url === immutableRevisionURL) return json(metadata);
    if (url === treeURL) return json(tree);
    if (url === fileURL) {
      transferCount += 1;
      fileStartedResolve?.();
      const signal = init?.signal;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) { signal?.addEventListener("abort", () => controller.error(new Error("cancelled")), { once: true }); },
      });
      return new Response(stream, { status: 200, headers: { "content-length": String(Buffer.byteLength(csv)), etag: '"dataset-v1"' } });
    }
    throw new Error(`Unexpected provider request: ${url}`);
  };
  const request = { op: "downloadDatasetFile" as const, provider: "huggingface" as const, repoId: "owner/data", revision: commit, config: "default", split: "train", filePath: "data/train.csv" };
  const service = new DatasetCatalogServiceV153Row1418({ root, async createNetwork() { return { fetch: stalledFetch }; } });
  t.after(() => service.dispose());
  const initial = await service.handle(request);
  assert.equal(initial.op, "downloadDatasetFile");
  if (initial.op !== "downloadDatasetFile") throw new Error("Expected download result.");
  await fileStarted;
  const duplicate = await service.handle(request);
  assert.equal(duplicate.op, "downloadDatasetFile");
  if (duplicate.op !== "downloadDatasetFile") throw new Error("Expected shared active download.");
  assert.equal(duplicate.download.id, initial.download.id);
  assert.equal(transferCount, 1, "same pinned source identity has one active writer");

  const cancelled = await service.handle({ op: "cancelDatasetDownload", downloadId: initial.download.id });
  assert.equal(cancelled.op, "cancelDatasetDownload");
  if (cancelled.op !== "cancelDatasetDownload") throw new Error("Expected paused download.");
  assert.equal(cancelled.download.status, "paused");
  await service.dispose();

  const restarted = new DatasetCatalogServiceV153Row1418({ root, async createNetwork() {
    return { fetch: async (input) => {
      const url = String(input);
      if (url === revisionURL || url === immutableRevisionURL) return json(metadata);
      if (url === treeURL) return json(tree);
      if (url === fileURL) return new Response(csv, { status: 200, headers: { "content-length": String(Buffer.byteLength(csv)), etag: '"dataset-v1"' } });
      throw new Error(`Unexpected provider request after restart: ${url}`);
    } };
  } });
  t.after(() => restarted.dispose());
  const restored = await restarted.handle({ op: "listDatasetDownloads" });
  assert.equal(restored.op, "listDatasetDownloads");
  if (restored.op !== "listDatasetDownloads") throw new Error("Expected restored download list.");
  assert.equal(restored.downloads[0]?.status, "paused");
  const resumed = await restarted.handle(request);
  assert.equal(resumed.op, "downloadDatasetFile");
  if (resumed.op !== "downloadDatasetFile") throw new Error("Expected explicit retry.");
  let finalStatus = resumed.download.status;
  for (let attempt = 0; attempt < 300 && finalStatus === "downloading"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const list = await restarted.handle({ op: "listDatasetDownloads" });
    if (list.op === "listDatasetDownloads") finalStatus = list.downloads[0]?.status ?? finalStatus;
  }
  assert.equal(finalStatus, "completed");
});
