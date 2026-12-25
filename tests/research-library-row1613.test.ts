import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  classifyPaperUrl,
  normalizeArxivId,
  paperEvaluationLinkLabel,
  researchLibraryRequestSchema,
} from "../packages/shared/src/train-and-export/researchLibraryV153Row1613.ts";
import { ResearchLibraryServiceV153Row1613 } from "../packages/desktop/src/main/training/researchLibraryV153Row1613.ts";
import { parseArxivAtom } from "../packages/desktop/src/main/training/researchLibraryFetchV153Row1613.ts";

const pdfBytes = Buffer.from("%PDF-1.4\n%fake paper bytes for tests\n");
const pdfSHA256 = createHash("sha256").update(pdfBytes).digest("hex");
const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry>
<id>http://arxiv.org/abs/1706.03762v7</id>
<title>Attention Is All You Need</title>
<summary>We propose the Transformer.</summary>
<published>2017-06-12T17:57:34Z</published><updated>2023-08-02T00:41:18Z</updated>
<author><name>Ashish Vaswani</name></author><author><name>Noam Shazeer</name></author>
<category term="cs.CL"/><link href="https://arxiv.org/abs/1706.03762v7" rel="alternate" type="text/html"/>
<link title="pdf" href="https://arxiv.org/pdf/1706.03762v7" rel="related" type="application/pdf"/>
<link rel="license" href="http://arxiv.org/licenses/nonexclusive-distrib/1.0/"/>
</entry></feed>`;

function makeService(
  root: string,
  fetcher: typeof fetch,
  options: { offline?: boolean; extractionFails?: boolean; noExtractor?: boolean } = {},
) {
  let networkCreations = 0;
  const service = new ResearchLibraryServiceV153Row1613({
    root,
    isOffline: () => options.offline === true,
    now: () => 1_700_000_000_000,
    async createNetwork() {
      networkCreations += 1;
      return { fetch: fetcher };
    },
    ...(options.noExtractor
      ? {}
      : {
          extractPdfText: async () => {
            if (options.extractionFails) throw new Error("helper exploded");
            return { pages: [{ text: "The Transformer dispenses with recurrence entirely." }] };
          },
        }),
    async resolveLinkTarget(kind, id) {
      return id === "job-1" && kind === "training-job"
        ? "My fine-tune"
        : id === "hf/model" && kind === "model"
          ? "Model"
          : undefined;
    },
  });
  return { service, networkCreations: () => networkCreations };
}

function arXivFetcher(requests: string[]): typeof fetch {
  return async (input) => {
    const url = String(input);
    requests.push(url);
    if (url.startsWith("https://export.arxiv.org/api/query"))
      return new Response(atom, {
        status: 200,
        headers: { "content-type": "application/atom+xml" },
      });
    if (url === "https://arxiv.org/pdf/1706.03762v7")
      return new Response(pdfBytes, {
        status: 200,
        headers: { "content-type": "application/pdf" },
      });
    throw new Error(`Unexpected request: ${url}`);
  };
}

test("evaluation results are a link target with a label from the evaluation record", () => {
  const paperId = "6f1c1c2e-8a4b-4f39-9a3e-2b7c1d0e5f6a";
  assert.equal(researchLibraryRequestSchema.safeParse({ op: "linkPaper", paperId, targetKind: "evaluation", targetId: "e" }).success, true);
  assert.equal(researchLibraryRequestSchema.safeParse({ op: "linkPaper", paperId, targetKind: "benchmark", targetId: "e" }).success, false);
  assert.equal(
    paperEvaluationLinkLabel({ metricName: "exact-match", metric: { status: "measured", value: 0.75 }, evaluationSetVersion: "heldout-v1", artifactId: "adapter-1" }),
    "exact-match 0.75 on heldout-v1 · adapter-1",
  );
  assert.equal(
    paperEvaluationLinkLabel({ metricName: "loss", metric: { status: "missing", reason: "not run" }, evaluationSetVersion: "v2", artifactId: "a" }),
    "loss not measured on v2 · a",
  );
});

test("shared rules: arXiv IDs, URL classification and strict schemas", () => {
  assert.equal(normalizeArxivId("arXiv:1706.03762v2"), "1706.03762v2");
  assert.equal(normalizeArxivId("not a paper"), undefined);
  assert.deepEqual(classifyPaperUrl("https://huggingface.co/papers/1706.03762"), {
    kind: "huggingface",
    arxivId: "1706.03762",
    url: "https://huggingface.co/papers/1706.03762",
  });
  assert.throws(() => classifyPaperUrl("http://example.com/paper.pdf"), /https/u);
  assert.throws(() => classifyPaperUrl("https://huggingface.co/papers/not-an-id"), /arXiv ID/u);
  assert.equal(
    researchLibraryRequestSchema.safeParse({
      op: "addPaperByArxiv",
      arxivId: "1706.03762",
      accessToken: "x",
    }).success,
    false,
  );
  assert.equal(parseArxivAtom(atom, "1706.03762").title, "Attention Is All You Need");
  assert.throws(() => parseArxivAtom(atom, "2001.00001"), /different paper/u);
});

test("arXiv add fetches metadata and PDF once, stores them verbatim, and dedupes without fetching", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-research-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const requests: string[] = [];
  const { service, networkCreations } = makeService(root, arXivFetcher(requests));

  const added = await service.handle({ op: "addPaperByArxiv", arxivId: "1706.03762" });
  assert.equal(added.op, "addPaperByArxiv");
  if (added.op !== "addPaperByArxiv") throw new Error("Expected an add result.");
  assert.equal(added.alreadyPresent, false);
  assert.equal(added.paper.title, "Attention Is All You Need");
  assert.deepEqual(added.paper.authors, ["Ashish Vaswani", "Noam Shazeer"]);
  assert.equal(added.paper.fetchedLicense, "http://arxiv.org/licenses/nonexclusive-distrib/1.0/");
  assert.equal(added.paper.fileSHA256, pdfSHA256);
  assert.equal(added.paper.retrievedAt, 1_700_000_000_000);
  assert.equal(added.paper.extraction.status, "ok");
  assert.equal(requests.length, 2, "one metadata request and one PDF request");
  assert.deepEqual(await readFile(added.paper.localPdfPath!), pdfBytes);

  const detail = await service.handle({ op: "getPaper", paperId: added.paper.id });
  assert.equal(detail.op, "getPaper");
  if (detail.op !== "getPaper") throw new Error("Expected a detail result.");
  assert.match(detail.detail.text, /dispenses with recurrence/u);
  assert.equal(detail.detail.fileProblem, undefined);

  const search = await service.handle({ op: "listPapers", query: "recurrence" });
  assert.equal(search.op, "listPapers");
  if (search.op !== "listPapers") throw new Error("Expected a list result.");
  assert.equal(search.papers.length, 1);
  assert.match(search.papers[0]!.excerpt ?? "", /recurrence/u);

  const before = requests.length;
  const again = await service.handle({ op: "addPaperByArxiv", arxivId: "1706.03762v7" });
  if (again.op !== "addPaperByArxiv") throw new Error("Expected an add result.");
  assert.equal(again.alreadyPresent, true);
  assert.equal(requests.length, before, "a duplicate add must not fetch");

  // Notes and the entered license change; fetched metadata never does.
  const noted = await service.handle({
    op: "updatePaperNotes",
    paperId: added.paper.id,
    notes: "for the lab",
    enteredLicense: "see arXiv license",
  });
  if (noted.op !== "updatePaperNotes") throw new Error("Expected an update result.");
  assert.equal(noted.paper.notes, "for the lab");
  assert.equal(noted.paper.fetchedLicense, added.paper.fetchedLicense);
  assert.equal(noted.paper.title, added.paper.title);

  // Links validate against the owning records and dedupe.
  await assert.rejects(
    service.handle({
      op: "linkPaper",
      paperId: added.paper.id,
      targetKind: "training-job",
      targetId: "missing",
    }),
    /not in the library/u,
  );
  const linked = await service.handle({
    op: "linkPaper",
    paperId: added.paper.id,
    targetKind: "training-job",
    targetId: "job-1",
  });
  if (linked.op !== "linkPaper") throw new Error("Expected a link result.");
  assert.equal(linked.paper.links[0]?.label, "My fine-tune");
  await assert.rejects(
    service.handle({
      op: "linkPaper",
      paperId: added.paper.id,
      targetKind: "training-job",
      targetId: "job-1",
    }),
    /already linked/u,
  );
  assert.deepEqual(
    (await service.linkIndex()).map((entry) => entry.targetId),
    ["job-1"],
  );
  const unlinked = await service.handle({
    op: "unlinkPaper",
    paperId: added.paper.id,
    targetKind: "training-job",
    targetId: "job-1",
  });
  if (unlinked.op !== "unlinkPaper") throw new Error("Expected an unlink result.");
  assert.equal(unlinked.paper.links.length, 0);
  assert.equal(networkCreations(), 1, "reads, notes and links never build a network client");

  // A new service over the same directory reads the same library (restart persistence).
  const reopened = makeService(root, arXivFetcher([])).service;
  const listed = await reopened.handle({ op: "listPapers" });
  if (listed.op !== "listPapers") throw new Error("Expected a list result.");
  assert.equal(listed.papers[0]?.paper.id, added.paper.id);
});

test("Hugging Face paper URL admits through its arXiv record and keeps the entered URL", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-research-hf-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { service } = makeService(root, arXivFetcher([]));
  const added = await service.handle({
    op: "addPaperByUrl",
    url: "https://huggingface.co/papers/1706.03762",
  });
  if (added.op !== "addPaperByUrl") throw new Error("Expected an add result.");
  assert.equal(added.paper.sourceKind, "huggingface");
  assert.equal(added.paper.enteredSource, "https://huggingface.co/papers/1706.03762");
  assert.equal(added.paper.sourceUrl, "https://arxiv.org/abs/1706.03762v7");
});

test("generic HTML stores only stated meta tags and never fetches the discovered PDF link", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-research-html-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const requests: string[] = [];
  const html = `<html><head><meta name="citation_title" content="A Generic Paper"><meta name="citation_author" content="Ada Lovelace"><meta name="citation_pdf_url" content="https://example.com/paper.pdf"></head><body>Body about engines.</body></html>`;
  const fetcher: typeof fetch = async (input) => {
    requests.push(String(input));
    return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
  };
  const { service } = makeService(root, fetcher);
  const added = await service.handle({ op: "addPaperByUrl", url: "https://example.com/abs" });
  if (added.op !== "addPaperByUrl") throw new Error("Expected an add result.");
  assert.equal(added.paper.title, "A Generic Paper");
  assert.deepEqual(added.paper.authors, ["Ada Lovelace"]);
  assert.equal(added.paper.pdfUrl, "https://example.com/paper.pdf");
  assert.equal(added.paper.fileSHA256, undefined);
  assert.deepEqual(
    requests,
    ["https://example.com/abs"],
    "the discovered PDF link is metadata, not a fetch",
  );
  const search = await service.handle({ op: "listPapers", query: "engines" });
  if (search.op !== "listPapers") throw new Error("Expected a list result.");
  assert.equal(search.papers.length, 1);
});

test("local PDF is copied and hashed; offline blocks remote adds before any network; failures store nothing", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-research-local-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "my-paper.pdf");
  await writeFile(source, pdfBytes);
  const { service, networkCreations } = makeService(
    root,
    async () => {
      throw new Error("no network in this test");
    },
    { offline: true },
  );

  const added = await service.handle({
    op: "addPaperFromFile",
    path: source,
    title: "Entered title",
    license: "CC-BY-4.0 (entered)",
  });
  if (added.op !== "addPaperFromFile") throw new Error("Expected an add result.");
  assert.equal(added.paper.sourceKind, "local-file");
  assert.equal(added.paper.fileSHA256, pdfSHA256);
  assert.equal(
    added.paper.fetchedLicense,
    undefined,
    "nothing was fetched, so no fetched license is invented",
  );
  assert.equal(added.paper.enteredLicense, "CC-BY-4.0 (entered)");
  assert.deepEqual(await readFile(source), pdfBytes, "the original file is untouched");
  assert.equal(networkCreations(), 0);

  await assert.rejects(
    service.handle({ op: "addPaperByArxiv", arxivId: "2001.00001" }),
    /Work offline/u,
  );
  assert.equal(networkCreations(), 0, "offline refusal happens before a network client is built");

  await assert.rejects(
    service.handle({ op: "addPaperByUrl", url: "https://127.0.0.1/paper.pdf" }),
    /public host/u,
  );

  const failing = makeService(
    await mkdtemp(join(tmpdir(), "orvlet-research-fail-")),
    async () => new Response("no", { status: 404 }),
  ).service;
  await assert.rejects(
    failing.handle({ op: "addPaperByUrl", url: "https://example.com/missing.pdf" }),
    /404/u,
  );
  const listed = await failing.handle({ op: "listPapers" });
  if (listed.op !== "listPapers") throw new Error("Expected a list result.");
  assert.equal(listed.papers.length, 0, "a failed add leaves no record");
});

test("extraction failure and a missing extractor still admit the paper with an honest status", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-research-extract-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const failed = makeService(root, arXivFetcher([]), { extractionFails: true }).service;
  const added = await failed.handle({ op: "addPaperByArxiv", arxivId: "1706.03762" });
  if (added.op !== "addPaperByArxiv") throw new Error("Expected an add result.");
  assert.equal(added.paper.extraction.status, "failed");

  const root2 = await mkdtemp(join(tmpdir(), "orvlet-research-extract2-"));
  t.after(() => rm(root2, { recursive: true, force: true }));
  const unavailable = makeService(root2, arXivFetcher([]), { noExtractor: true }).service;
  const added2 = await unavailable.handle({ op: "addPaperByArxiv", arxivId: "1706.03762" });
  if (added2.op !== "addPaperByArxiv") throw new Error("Expected an add result.");
  assert.equal(added2.paper.extraction.status, "unavailable");

  const deleted = await unavailable.handle({ op: "deletePaper", paperId: added2.paper.id });
  assert.equal(deleted.op, "deletePaper");
  const listed = await unavailable.handle({ op: "listPapers" });
  if (listed.op !== "listPapers") throw new Error("Expected a list result.");
  assert.equal(listed.papers.length, 0);
});
