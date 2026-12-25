import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatasetCatalogServiceV153Row1418 } from "../packages/desktop/src/main/training/datasetCatalogV153Row1418.ts";

// Concurrent start, restart and Retry requests for one pinned file must all get the single claimed transfer.

const commit = "a".repeat(40);
const csv = "text\nalpha\nbeta\n";
const bytes = Buffer.from(csv);
const sha256 = createHash("sha256").update(csv).digest("hex");
const metadata = { id: "owner/data", sha: commit, cardData: { license: "mit" }, siblings: [{ rfilename: "data/train.csv" }] };
const goodTree = [{ type: "file", path: "data/train.csv", size: bytes.length, oid: "e".repeat(40), lfs: { oid: sha256, size: bytes.length } }];
const wrongTree = [{ ...goodTree[0]!, lfs: { oid: "c".repeat(64), size: bytes.length } }];
const treeURL = `https://huggingface.co/api/datasets/owner/data/tree/${commit}?recursive=true`;
const revisionURL = `https://huggingface.co/api/datasets/owner/data/revision/main`;
const immutableRevisionURL = `https://huggingface.co/api/datasets/owner/data/revision/${commit}`;
const fileURL = `https://huggingface.co/datasets/owner/data/resolve/${commit}/data/train.csv`;
const request = { op: "downloadDatasetFile" as const, provider: "huggingface" as const, repoId: "owner/data", revision: commit, config: "default", split: "train", filePath: "data/train.csv" };

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function fullFile(): Response {
  return new Response(bytes, { status: 200, headers: { "content-length": String(bytes.length), etag: '"dataset-v1"' } });
}

async function waitForStatus(service: DatasetCatalogServiceV153Row1418, wanted: string): Promise<string | undefined> {
  let status: string | undefined;
  for (let attempt = 0; attempt < 300 && status !== wanted; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const listed = await service.handle({ op: "listDatasetDownloads" });
    if (listed.op === "listDatasetDownloads") status = listed.downloads[0]?.status;
  }
  return status;
}

async function settle(service: DatasetCatalogServiceV153Row1418): Promise<void> {
  // Let every transfer that was started, including a duplicate writer, reach its file request.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    await service.handle({ op: "listDatasetDownloads" });
  }
}

function downloads(results: Awaited<ReturnType<DatasetCatalogServiceV153Row1418["handle"]>>[]) {
  return results.map((result) => {
    assert.equal(result.op, "downloadDatasetFile");
    if (result.op !== "downloadDatasetFile") throw new Error("Expected download result.");
    return result.download;
  });
}

async function tempRoot(t: test.TestContext, name: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `orvlet-catalog-claim-${name}-`));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return root;
}

test("two simultaneous first downloads of a new file share one running transfer", async (t) => {
  const root = await tempRoot(t, "first");
  let fileRequests = 0;
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url === revisionURL || url === immutableRevisionURL) return json(metadata);
    if (url === treeURL) return json(goodTree);
    if (url === fileURL) { fileRequests += 1; return fullFile(); }
    throw new Error(`Unexpected provider request: ${url}`);
  };
  const service = new DatasetCatalogServiceV153Row1418({ root, async createNetwork() { return { fetch: fetcher }; } });
  t.after(() => service.dispose());

  const [first, second] = downloads(await Promise.all([service.handle(request), service.handle(request)]));
  assert.equal(first!.status, "downloading");
  assert.equal(second!.status, "downloading", "the second caller gets the claimed running record, not a schema error");
  assert.equal(second!.id, first!.id);
  assert.equal(await waitForStatus(service, "completed"), "completed");
  await settle(service);
  assert.equal(fileRequests, 1, "one pinned file has one writer");
});

test("two simultaneous restarts of a stale download start one writer", async (t) => {
  const root = await tempRoot(t, "stale");
  let currentTree: unknown = wrongTree;
  let fileRequests = 0;
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url === revisionURL || url === immutableRevisionURL) return json(metadata);
    if (url === treeURL) return json(currentTree);
    if (url === fileURL) { fileRequests += 1; return fullFile(); }
    throw new Error(`Unexpected provider request: ${url}`);
  };
  const service = new DatasetCatalogServiceV153Row1418({ root, async createNetwork() { return { fetch: fetcher }; } });
  t.after(() => service.dispose());

  await service.handle(request);
  assert.equal(await waitForStatus(service, "stale"), "stale");
  await settle(service);
  assert.equal(fileRequests, 1);

  currentTree = goodTree;
  const [first, second] = downloads(await Promise.all([service.handle(request), service.handle(request)]));
  assert.equal(first!.status, "downloading");
  assert.equal(second!.status, "downloading");
  assert.equal(second!.id, first!.id);
  assert.equal(await waitForStatus(service, "completed"), "completed");
  await settle(service);
  assert.equal(fileRequests, 2, "the stale restart is claimed once, so only one new writer requests the file");
  const listed = await service.handle({ op: "listDatasetDownloads" });
  if (listed.op === "listDatasetDownloads") assert.equal(listed.downloads[0]?.sha256, sha256);
});

test("two simultaneous Retries of a failed download both return the new running transfer", async (t) => {
  const root = await tempRoot(t, "retry");
  const firstChunk = 4;
  let fileRequests = 0;
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url === revisionURL || url === immutableRevisionURL) return json(metadata);
    if (url === treeURL) return json(goodTree);
    if (url === fileURL) {
      fileRequests += 1;
      if (fileRequests === 1) return new Response(bytes.subarray(0, firstChunk), { status: 200, headers: { "content-length": String(bytes.length), etag: '"dataset-v1"' } });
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

  await service.handle(request);
  assert.equal(await waitForStatus(service, "failed"), "failed");
  await settle(service);

  const [first, second] = downloads(await Promise.all([service.handle(request), service.handle(request)]));
  assert.equal(first!.status, "downloading");
  assert.equal(second!.status, "downloading", "the second Retry gets the new running record, not the old failed one");
  assert.equal(second!.id, first!.id);
  assert.equal(await waitForStatus(service, "completed"), "completed");
  await settle(service);
  assert.equal(fileRequests, 2, "the two Retries share one resumed transfer");
});
