// Row 2380 (specs/knowledge-link-import.md): the Host side of "Import links": request validation, per-link results, and the links
// folder becoming a source only when something was saved. The network is a stub; public IP literals skip DNS.
// Run: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/knowledgeLinkImportRequest.row2380.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { KnowledgeCollectionView } from "@orvlet/shared";
import { runKnowledgeLinkImport } from "../src/knowledge/knowledgeLinkImportRequest.js";

const view = { id: "kc_test-0001" } as unknown as KnowledgeCollectionView;
const html = "<html><head><title>Hello</title></head><body><p>Hello world</p></body></html>";

function stubFetch(routes: Record<string, { status: number; type: string; body: string | Uint8Array }>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const route = routes[String(input)];
    if (!route) return new Response("nope", { status: 404 });
    return new Response(route.body as BodyInit, { status: route.status, headers: { "content-type": route.type } });
  }) as typeof fetch;
}

async function withRoot<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-link-import-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("a page and a PDF are saved, a 404 fails on its own, and the links folder becomes a source once", async () => {
  await withRoot(async (linksRoot) => {
    const added: string[] = [];
    const pdf = new TextEncoder().encode("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
    const outcome = await runKnowledgeLinkImport(
      { id: "kc_test-0001", urls: ["http://93.184.216.34/page", "http://93.184.216.34/report.pdf", "http://93.184.216.34/missing", "http://93.184.216.34/page"] },
      {
        fetchImpl: stubFetch({
          "http://93.184.216.34/page": { status: 200, type: "text/html", body: html },
          "http://93.184.216.34/report.pdf": { status: 200, type: "application/pdf", body: pdf },
        }),
        linksRoot,
        addSourcePath: async (path) => (added.push(path), view),
        view: async () => view,
      },
    );
    assert.deepEqual(outcome.results.map((r) => [r.status, r.status === "saved" ? r.kind : r.reason]), [["saved", "html"], ["saved", "pdf"], ["failed", "The server answered 404."]]);
    assert.deepEqual(added, [join(linksRoot, "kc_test-0001")]);
    assert.equal((await readdir(join(linksRoot, "kc_test-0001"))).length, 2);
  });
});

test("when nothing is saved no source is added", async () => {
  await withRoot(async (linksRoot) => {
    const added: string[] = [];
    const outcome = await runKnowledgeLinkImport(
      { id: "kc_test-0001", urls: ["http://127.0.0.1:9/x", "ftp://example.com/a"] },
      { fetchImpl: stubFetch({}), linksRoot, addSourcePath: async (path) => (added.push(path), view), view: async () => view },
    );
    assert.equal(outcome.results.every((r) => r.status === "failed"), true);
    assert.deepEqual(added, []);
  });
});

test("an empty list, too many links and an unknown collection are refused", async () => {
  const deps = { fetchImpl: stubFetch({}), linksRoot: tmpdir(), addSourcePath: async () => view, view: async () => view };
  await assert.rejects(runKnowledgeLinkImport({ id: "kc_test-0001", urls: ["  ", ""] }, deps), /at least one link/u);
  await assert.rejects(runKnowledgeLinkImport({ id: "kc_test-0001", urls: Array.from({ length: 51 }, (_, i) => `http://93.184.216.34/${i}`) }, deps), /at most 50/u);
  await assert.rejects(runKnowledgeLinkImport({ id: "kc_gone-0001", urls: ["http://93.184.216.34/a"] }, { ...deps, view: async () => { throw new Error("This knowledge collection no longer exists."); } }), /no longer exists/u);
});
