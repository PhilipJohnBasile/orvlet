// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Tests for OpenZIM v5/v6 offline local reader and Knowledge Collection indexing (specs/hybrid-document-rag.md, #3278).
import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { deflateSync, zstdCompressSync } from "node:zlib";
import { createKnowledgeService } from "../src/knowledge/knowledgeService.js";
import { createKnowledgeStore } from "../src/knowledge/knowledgeStore.js";
import {
  extractPlainTextFromHtml,
  openZimArchive,
  zimZstdFrame,
  ZIM_HEADER_BYTES,
  ZIM_MAGIC,
  ZimArchiveError,
} from "../src/knowledge/zimArchiveReader.js";

interface SyntheticZimArticle {
  namespace: string;
  url: string;
  title: string;
  mimeType: string;
  body: string;
  clusterIndex?: number;
}

interface SyntheticZimClusterSpec {
  compression: number; // 0/1 = none, 2 = zlib, 4 = xz, 5 = zstd
  extended?: boolean;
}

/** Builds a spec-compliant synthetic OpenZIM v5/v6 binary buffer for offline tests. */
function buildSyntheticZim(input: {
  majorVersion?: 5 | 6;
  minorVersion?: number;
  articles: SyntheticZimArticle[];
  redirects?: Array<{ namespace: string; url: string; title: string; redirectIndex: number }>;
  clusters?: SyntheticZimClusterSpec[];
}): Buffer {
  const majorVersion = input.majorVersion ?? 6;
  const minorVersion = input.minorVersion ?? 1;
  const mimeTypes = [...new Set(input.articles.map((a) => a.mimeType))];
  const mimeListBuf = Buffer.from(`${mimeTypes.join("\0")}\0\0`, "utf8");

  const clusterCount = Math.max(1, input.clusters?.length ?? 1);
  const clusterBlobs: Buffer[][] = Array.from({ length: clusterCount }, () => []);
  const blobCoords: Array<{ clusterNumber: number; blobNumber: number }> = [];
  for (const article of input.articles) {
    const cIdx = article.clusterIndex ?? 0;
    const bIdx = clusterBlobs[cIdx]!.length;
    clusterBlobs[cIdx]!.push(Buffer.from(article.body, "utf8"));
    blobCoords.push({ clusterNumber: cIdx, blobNumber: bIdx });
  }

  const entryBuffers: Buffer[] = [];
  input.articles.forEach((article, idx) => {
    const mimeIdx = mimeTypes.indexOf(article.mimeType);
    const coord = blobCoords[idx]!;
    const head = Buffer.alloc(16);
    head.writeUInt16LE(mimeIdx, 0);
    head.writeUInt8(0, 2);
    head.writeUInt8(article.namespace.charCodeAt(0), 3);
    head.writeUInt32LE(1, 4);
    head.writeUInt32LE(coord.clusterNumber, 8);
    head.writeUInt32LE(coord.blobNumber, 12);
    entryBuffers.push(Buffer.concat([head, Buffer.from(`${article.url}\0${article.title}\0`, "utf8")]));
  });
  for (const redirect of input.redirects ?? []) {
    const head = Buffer.alloc(12);
    head.writeUInt16LE(0xffff, 0);
    head.writeUInt8(0, 2);
    head.writeUInt8(redirect.namespace.charCodeAt(0), 3);
    head.writeUInt32LE(1, 4);
    head.writeUInt32LE(redirect.redirectIndex, 8);
    entryBuffers.push(Buffer.concat([head, Buffer.from(`${redirect.url}\0${redirect.title}\0`, "utf8")]));
  }

  const totalEntries = entryBuffers.length;
  const builtClusters: Buffer[] = clusterBlobs.map((blobs, idx) => {
    const spec = input.clusters?.[idx] ?? { compression: 1, extended: false };
    const extended = spec.extended === true;
    const offsetSize = extended ? 8 : 4;
    const tableBytes = (blobs.length + 1) * offsetSize;
    const offsetsBuf = Buffer.alloc(tableBytes);
    let cursor = tableBytes;
    blobs.forEach((blob, bIdx) => {
      if (extended) offsetsBuf.writeBigUInt64LE(BigInt(cursor), bIdx * 8);
      else offsetsBuf.writeUInt32LE(cursor, bIdx * 4);
      cursor += blob.length;
    });
    if (extended) offsetsBuf.writeBigUInt64LE(BigInt(cursor), blobs.length * 8);
    else offsetsBuf.writeUInt32LE(cursor, blobs.length * 4);
    const rawPayload = Buffer.concat([offsetsBuf, ...blobs]);
    const body = spec.compression === 5 ? zstdCompressSync(rawPayload) : spec.compression === 2 ? deflateSync(rawPayload) : rawPayload;
    const infoByte = Buffer.from([(spec.compression & 0x0f) | (extended ? 0x10 : 0)]);
    return Buffer.concat([infoByte, body]);
  });

  const mimeListPos = ZIM_HEADER_BYTES;
  const urlPtrPos = mimeListPos + mimeListBuf.length;
  const titlePtrPos = urlPtrPos + totalEntries * 8;
  const clusterPtrPos = titlePtrPos + totalEntries * 4;
  const entriesStart = clusterPtrPos + clusterCount * 8;

  const entryOffsets: number[] = [];
  let cursor = entriesStart;
  for (const entryBuf of entryBuffers) {
    entryOffsets.push(cursor);
    cursor += entryBuf.length;
  }
  const clusterOffsets: number[] = [];
  for (const clusterBuf of builtClusters) {
    clusterOffsets.push(cursor);
    cursor += clusterBuf.length;
  }
  const checksumPos = cursor;
  const checksumBuf = Buffer.alloc(16, 0xab);

  const header = Buffer.alloc(ZIM_HEADER_BYTES);
  header.writeUInt32LE(ZIM_MAGIC, 0);
  header.writeUInt16LE(majorVersion, 4);
  header.writeUInt16LE(minorVersion, 6);
  Buffer.from("0123456789abcdef0123456789abcdef", "hex").copy(header, 8);
  header.writeUInt32LE(totalEntries, 24);
  header.writeUInt32LE(clusterCount, 28);
  header.writeBigUInt64LE(BigInt(urlPtrPos), 32);
  header.writeBigUInt64LE(BigInt(titlePtrPos), 40);
  header.writeBigUInt64LE(BigInt(clusterPtrPos), 48);
  header.writeBigUInt64LE(BigInt(mimeListPos), 56);
  header.writeUInt32LE(0, 64);
  header.writeUInt32LE(0xffffffff, 68);
  header.writeBigUInt64LE(BigInt(checksumPos), 72);

  const urlPtrBuf = Buffer.alloc(totalEntries * 8);
  entryOffsets.forEach((off, idx) => urlPtrBuf.writeBigUInt64LE(BigInt(off), idx * 8));
  const titlePtrBuf = Buffer.alloc(totalEntries * 4);
  // Reverse title order to confirm title pointer table is respected.
  for (let i = 0; i < totalEntries; i += 1) titlePtrBuf.writeUInt32LE(totalEntries - 1 - i, i * 4);
  const clusterPtrBuf = Buffer.alloc(clusterCount * 8);
  clusterOffsets.forEach((off, idx) => clusterPtrBuf.writeBigUInt64LE(BigInt(off), idx * 8));

  return Buffer.concat([
    header,
    mimeListBuf,
    urlPtrBuf,
    titlePtrBuf,
    clusterPtrBuf,
    ...entryBuffers,
    ...builtClusters,
    checksumBuf,
  ]);
}

describe("OpenZIM local archive reader (#3278)", () => {
  test("parses OpenZIM v6 uncompressed and zlib clusters, redirects, and HTML text offline", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orvlet-zim-test-"));
    try {
      const zimPath = join(dir, "docs.zim");
      const bytes = buildSyntheticZim({
        majorVersion: 6,
        minorVersion: 1,
        clusters: [
          { compression: 1, extended: false },
          { compression: 2, extended: true },
        ],
        articles: [
          {
            namespace: "C",
            url: "rust_ownership",
            title: "Rust Ownership Guide",
            mimeType: "text/html",
            body: "<html><head><style>body{color:red}</style></head><body><h1>Ownership</h1><script>alert(1)</script><p>Every value in Rust has a single owner &amp; deterministic drop.</p></body></html>",
            clusterIndex: 0,
          },
          {
            namespace: "C",
            url: "mlx_kv_cache",
            title: "MLX KV Cache Notes",
            mimeType: "text/plain",
            body: "Asymmetric Q8 keys paired with 4-bit values preserve long-context tool accuracy.",
            clusterIndex: 1,
          },
        ],
        redirects: [
          { namespace: "C", url: "ownership_alias", title: "Ownership Alias", redirectIndex: 0 },
        ],
      });
      await writeFile(zimPath, bytes);

      const archive = await openZimArchive(zimPath);
      try {
        assert.equal(archive.header.magicNumber, ZIM_MAGIC);
        assert.equal(archive.header.majorVersion, 6);
        assert.equal(archive.header.articleCount, 3);
        assert.equal(archive.header.clusterCount, 2);
        assert.deepEqual(archive.mimeTypes, ["text/html", "text/plain"]);

        const titleEntries = await archive.listTitleEntries({ limit: 10 });
        assert.equal(titleEntries.length, 3);
        assert.equal(titleEntries[0]?.kind, "redirect");
        assert.equal(titleEntries[2]?.title, "Rust Ownership Guide");

        const extracted = await archive.extractIndexableArticles();
        assert.equal(extracted.skipped.length, 0);
        assert.equal(extracted.articles.length, 2);
        assert.match(extracted.articles[0]!.text, /Every value in Rust has a single owner & deterministic drop\./u);
        assert.doesNotMatch(extracted.articles[0]!.text, /alert\(1\)|color:red/u);
        assert.match(extracted.articles[1]!.text, /Asymmetric Q8 keys/u);
      } finally {
        await archive.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("bounds a final Zstandard frame followed by directory data", () => {
    const frame = zstdCompressSync(Buffer.from("archive article".repeat(2048)));
    assert.deepEqual(zimZstdFrame(Buffer.concat([frame, Buffer.from("directory data")])), frame);
    assert.throws(() => zimZstdFrame(frame.subarray(0, frame.length - 1)), ZimArchiveError);
  });

  test("rejects expanded output above the cap even when the frame fits the decoder window", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zim-output-bound-"));
    try {
      const path = join(dir, "compressed.zim");
      await writeFile(path, buildSyntheticZim({
        majorVersion: 6, clusters: [{ compression: 5 }],
        articles: [{ namespace: "C", url: "small", title: "Small", mimeType: "text/plain", body: "x".repeat(768) }],
      }));
      const archive = await openZimArchive(path, { maxClusterBytes: 128 });
      try {
        await assert.rejects(archive.readBlob(0, 0), (e) => e instanceof ZimArchiveError && e.code === "bounds_exceeded" && /Decompressed cluster/u.test(e.message));
      } finally {
        await archive.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("returns graceful bounded error on unsupported xz compression without crashing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orvlet-zim-codec-"));
    try {
      const xzPath = join(dir, "xz.zim");
      await writeFile(
        xzPath,
        buildSyntheticZim({
          majorVersion: 6,
          clusters: [{ compression: 4 }],
          articles: [
            { namespace: "C", url: "page1", title: "Xz Page", mimeType: "text/plain", body: "opaque" },
          ],
        }),
      );
      const archive = await openZimArchive(xzPath);
      try {
        await assert.rejects(
          () => archive.readBlob(0, 0),
          (error: unknown) =>
            error instanceof ZimArchiveError &&
            error.code === "unsupported_compression" &&
            /xz/iu.test(error.message),
        );
        const extracted = await archive.extractIndexableArticles();
        assert.equal(extracted.articles.length, 0);
        assert.equal(extracted.skipped.length, 1);
        assert.match(extracted.skipped[0]!.reason, /xz/iu);
      } finally {
        await archive.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("refuses symlinks atomically with O_NOFOLLOW and invalid magic bytes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orvlet-zim-sec-"));
    try {
      const target = join(dir, "real.zim");
      const link = join(dir, "link.zim");
      const corrupt = join(dir, "bad.zim");
      await writeFile(
        target,
        buildSyntheticZim({
          majorVersion: 5,
          articles: [{ namespace: "A", url: "intro", title: "Intro", mimeType: "text/plain", body: "hello" }],
        }),
      );
      await symlink(target, link);
      await writeFile(corrupt, Buffer.alloc(128, 0x00));

      await assert.rejects(
        () => openZimArchive(link),
        (error: unknown) => error instanceof ZimArchiveError && error.code === "symlink_refused",
      );
      await assert.rejects(
        () => openZimArchive(corrupt),
        (error: unknown) => error instanceof ZimArchiveError && error.code === "invalid_magic",
      );
      assert.equal(extractPlainTextFromHtml("<p>A &lt; B</p><script>x</script>"), "A < B");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("indexes a local .zim archive into a Knowledge Collection and retrieves passages via BM25", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orvlet-zim-kc-"));
    const dataDir = join(dir, "knowledge");
    const docsDir = join(dir, "docs");
    const zimPath = join(dir, "handbook.zim");
    let fetchCalls = 0;
    const service = createKnowledgeService({
      store: createKnowledgeStore(dataDir),
      credentials: { load: async () => null, save: async () => {}, delete: async () => {} },
      fetch: async () => {
        fetchCalls++;
        throw new Error("Network must never be called for offline ZIM indexing.");
      },
    });
    try {
      // Written with python-libzim 4.1.0, with native Zstandard compression.
      await copyFile(new URL("./fixtures/libzim-zstd.zim", import.meta.url), zimPath);
      const bounded = await openZimArchive(zimPath, { maxClusterBytes: 256 });
      try {
        await assert.rejects(() => bounded.readBlob(0, 0), (error) => error instanceof ZimArchiveError && error.code === "bounds_exceeded");
      } finally {
        await bounded.close();
      }
      const collection = await service.createCollection({
        workspace: { workspacePath: docsDir },
        name: "Offline Encyclopedia",
        description: "Local ZIM knowledge archive",
        scope: "workspace",
      });
      await service.addSources({ id: collection.id, paths: [zimPath] });
      await service.whenIdle();

      const search = await service.search({
        workspace: { workspacePath: docsDir },
        query: "62 degrees thermal runaway",
      });
      assert.equal(fetchCalls, 0);
      assert.equal(search.method, "bm25");
      assert.equal(search.results.length, 1);
      assert.equal(search.results[0]!.path, zimPath);
      assert.equal(search.results[0]!.heading, "Battery Thermal Safeguards");
      assert.match(search.results[0]!.text, /62 degrees Celsius/u);
    } finally {
      service.disposeAll();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
