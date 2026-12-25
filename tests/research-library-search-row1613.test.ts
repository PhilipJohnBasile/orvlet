import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { researchLibraryRequestSchema } from "../packages/shared/src/train-and-export/researchLibraryV153Row1613.ts";
import { ResearchLibraryServiceV153Row1613 } from "../packages/desktop/src/main/training/researchLibraryV153Row1613.ts";
import {
  parseHfPapersSearch,
  arxivSearchUrl,
  hfPapersSearchUrl,
} from "../packages/desktop/src/main/training/researchLibrarySearchV153Row1613.ts";

const pdfBytes = Buffer.from("%PDF-1.4\n%fake paper bytes for tests\n");
const entry = (id: string, title: string) => `<entry>
<id>http://arxiv.org/abs/${id}</id><title>${title}</title>
<summary>Summary of ${title}.</summary><published>2020-01-02T00:00:00Z</published>
<author><name>First Author</name></author>
<link href="https://arxiv.org/abs/${id}" rel="alternate" type="text/html"/>
<link title="pdf" href="https://arxiv.org/pdf/${id}" rel="related" type="application/pdf"/>
</entry>`;
const searchAtom = `<feed xmlns="http://www.w3.org/2005/Atom">${entry("1706.03762v7", "Attention Is All You Need")}${entry("2001.00001v1", "Another Paper")}</feed>`;
const singleAtom = `<feed xmlns="http://www.w3.org/2005/Atom">${entry("1706.03762v7", "Attention Is All You Need")}</feed>`;
const hfSearchJson = JSON.stringify([
  {
    paper: {
      id: "1706.03762",
      title: "Attention Is All You Need",
      authors: [{ name: "Ashish Vaswani" }, { name: "Noam Shazeer" }],
      summary: "The dominant sequence transduction models…",
      publishedAt: "2017-06-12T17:57:34.000Z",
      ai_summary: "AI-generated text that must never be shown as the abstract.",
    },
  },
  { paper: { id: "not-an-arxiv-id", title: "Skipped entry" } },
]);

function makeService(root: string, fetcher: typeof fetch, options: { offline?: boolean } = {}) {
  let networkCreations = 0;
  const service = new ResearchLibraryServiceV153Row1613({
    root,
    isOffline: () => options.offline === true,
    now: () => 1_700_000_000_000,
    async createNetwork() {
      networkCreations += 1;
      return { fetch: fetcher };
    },
    extractPdfText: async () => ({ pages: [{ text: "Extracted body text." }] }),
    async resolveLinkTarget(kind, id) {
      return kind === "dataset" && id === "dl-1" ? "org/data · train.jsonl" : undefined;
    },
  });
  return { service, networkCreations: () => networkCreations };
}

test("search schemas and parsers keep only stated fields", () => {
  assert.equal(
    researchLibraryRequestSchema.safeParse({ op: "searchRemotePapers", source: "arxiv", query: "a" })
      .success,
    false,
    "a one-character query never reaches Main",
  );
  assert.equal(
    researchLibraryRequestSchema.safeParse({
      op: "searchRemotePapers",
      source: "arxiv",
      query: "attention",
      accessToken: "x",
    }).success,
    false,
  );
  assert.match(arxivSearchUrl("attention"), /^https:\/\/export\.arxiv\.org\/api\/query\?/u);
  assert.match(hfPapersSearchUrl("a b"), /q=a%20b/u);
  const candidates = parseHfPapersSearch(hfSearchJson, 20);
  assert.equal(candidates.length, 1, "entries without a readable arXiv ID are skipped");
  assert.equal(candidates[0]?.abstract, "The dominant sequence transduction models…");
  assert.deepEqual(candidates[0]?.authors, ["Ashish Vaswani", "Noam Shazeer"]);
  assert.equal(candidates[0]?.sourceUrl, "https://huggingface.co/papers/1706.03762");
  assert.throws(() => parseHfPapersSearch("not json", 20), /unreadable/u);
});

test("remote search is refused until explicit action, stores nothing, and round-trips on add", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-research-search-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const requests: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    requests.push(url);
    if (url.includes("search_query="))
      return new Response(searchAtom, { status: 200, headers: { "content-type": "application/atom+xml" } });
    if (url.startsWith("https://export.arxiv.org/api/query?id_list="))
      return new Response(singleAtom, { status: 200, headers: { "content-type": "application/atom+xml" } });
    if (url === "https://arxiv.org/pdf/1706.03762v7")
      return new Response(pdfBytes, { status: 200, headers: { "content-type": "application/pdf" } });
    throw new Error(`Unexpected request: ${url}`);
  };
  const { service, networkCreations } = makeService(root, fetcher);

  // No user action yet: local reads build no network client and make no request.
  await service.handle({ op: "listPapers" });
  assert.equal(networkCreations(), 0);
  assert.equal(requests.length, 0);

  const searched = await service.handle({
    op: "searchRemotePapers",
    source: "arxiv",
    query: "attention",
  });
  if (searched.op !== "searchRemotePapers") throw new Error("Expected a search result.");
  assert.deepEqual(
    searched.candidates.map((candidate) => candidate.arxivId),
    ["1706.03762v7", "2001.00001v1"],
  );
  assert.equal(searched.candidates[0]?.title, "Attention Is All You Need");
  assert.deepEqual(searched.candidates[0]?.authors, ["First Author"]);
  assert.equal(searched.candidates[0]?.inLibrary, false);
  assert.equal(requests.length, 1, "one submit is exactly one metadata request");

  const listed = await service.handle({ op: "listPapers" });
  if (listed.op !== "listPapers") throw new Error("Expected a list result.");
  assert.equal(listed.papers.length, 0, "search stores nothing");

  // Adding the candidate is the second explicit action and round-trips into the library.
  const added = await service.handle({ op: "addPaperByArxiv", arxivId: "1706.03762v7" });
  if (added.op !== "addPaperByArxiv") throw new Error("Expected an add result.");
  assert.equal(added.alreadyPresent, false);
  assert.equal(added.paper.title, "Attention Is All You Need");

  // Lineage: the round-tripped paper links to a training dataset record by its owner's id.
  const linked = await service.handle({
    op: "linkPaper",
    paperId: added.paper.id,
    targetKind: "dataset",
    targetId: "dl-1",
  });
  if (linked.op !== "linkPaper") throw new Error("Expected a link result.");
  assert.equal(linked.paper.links[0]?.label, "org/data · train.jsonl");

  // A repeat search marks the canonical ID as already present (version-free dedupe)…
  const again = await service.handle({
    op: "searchRemotePapers",
    source: "arxiv",
    query: "attention",
  });
  if (again.op !== "searchRemotePapers") throw new Error("Expected a search result.");
  assert.equal(again.candidates[0]?.inLibrary, true);
  assert.equal(again.candidates[0]?.libraryPaperId, added.paper.id);
  assert.equal(again.candidates[1]?.inLibrary, false);

  // …and a duplicate add by canonical ID fetches nothing.
  const before = requests.length;
  const duplicate = await service.handle({ op: "addPaperByArxiv", arxivId: "1706.03762" });
  if (duplicate.op !== "addPaperByArxiv") throw new Error("Expected an add result.");
  assert.equal(duplicate.alreadyPresent, true);
  assert.equal(requests.length, before, "canonical-ID dedupe must not fetch");
});

test("Hugging Face search uses one request; offline refuses search before any network", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-research-search-hf-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const requests: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    requests.push(String(input));
    return new Response(hfSearchJson, { status: 200, headers: { "content-type": "application/json" } });
  };
  const { service } = makeService(root, fetcher);
  const searched = await service.handle({
    op: "searchRemotePapers",
    source: "huggingface",
    query: "attention",
  });
  if (searched.op !== "searchRemotePapers") throw new Error("Expected a search result.");
  assert.equal(searched.candidates.length, 1);
  assert.deepEqual(requests, ["https://huggingface.co/api/papers/search?q=attention"]);

  const offlineRoot = await mkdtemp(join(tmpdir(), "orvlet-research-search-off-"));
  t.after(() => rm(offlineRoot, { recursive: true, force: true }));
  const offline = makeService(offlineRoot, fetcher, { offline: true });
  await assert.rejects(
    offline.service.handle({ op: "searchRemotePapers", source: "arxiv", query: "attention" }),
    /Work offline/u,
  );
  assert.equal(offline.networkCreations(), 0, "offline refusal precedes network construction");
});
