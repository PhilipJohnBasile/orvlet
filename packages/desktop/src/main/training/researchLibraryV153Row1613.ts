/**
 * Main's owner of the Model Lab research library (specs/model-lab-research-library.md): paper records,
 * stored files, extracted text, notes and links under `{dataRoot}/training/research-library/v1/`.
 * Network is built only for an explicit remote add, after the offline check. Paper text is never
 * handed to dataset preparation or training.
 */
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { currentOfflineModeState } from "@orvlet/shared/offline-guard";
import {
  arxivBaseId,
  classifyPaperUrl,
  normalizeArxivId,
  paperMatchesMetadata,
  paperTextExcerpt,
  researchLinkIndex,
  researchPaperSchema,
  RESEARCH_PAPER_MAX_FILE_BYTES,
  RESEARCH_PAPER_MAX_PAPERS,
  RESEARCH_PAPER_MAX_TEXT_CHARS,
  type PaperLinkTargetKind,
  type ResearchLibraryRequest,
  type ResearchLibraryResult,
  type ResearchPaper,
  type ResearchPaperLinkIndexEntry,
} from "@orvlet/shared/train-and-export";
import { ensurePrivateDirectory, hashFile } from "./datasetCatalogV153Row1418Storage.js";
import { ResearchPaperStore } from "./researchLibraryStorageV153Row1613.js";
import {
  assertPdfBytes,
  assertPublicHttpsUrl,
  fetchArxivPaper,
  fetchGenericPaper,
  type PaperAdmission,
} from "./researchLibraryFetchV153Row1613.js";
import { extractStoredPdfText } from "./researchLibraryExtractionV153Row1613.js";
import { searchRemotePapers } from "./researchLibrarySearchV153Row1613.js";

export interface ResearchLibraryNetwork {
  fetch: typeof fetch;
  disposeAndWait?(): Promise<void>;
}

/** Stored-copy PDF text port; the bundled helper extractor satisfies it. */
export type ResearchPdfTextExtractor = (
  path: string,
  signal?: AbortSignal,
) => Promise<{ pages: readonly { text: string }[] }>;

export interface ResearchLibraryOptions {
  root: string;
  createNetwork(): Promise<ResearchLibraryNetwork>;
  extractPdfText?: ResearchPdfTextExtractor;
  /** The current label of a link target from its existing owner; undefined when it does not exist. */
  resolveLinkTarget(kind: PaperLinkTargetKind, id: string): Promise<string | undefined>;
  now?: () => number;
  isOffline?: () => boolean;
}

export class ResearchLibraryServiceV153Row1613 {
  private readonly root: string;
  private readonly store: ResearchPaperStore;
  private readonly now: () => number;
  private readonly isOffline: () => boolean;

  constructor(private readonly options: ResearchLibraryOptions) {
    this.root = join(options.root, "v1");
    this.store = new ResearchPaperStore(this.root);
    this.now = options.now ?? Date.now;
    this.isOffline = options.isOffline ?? (() => currentOfflineModeState()?.isOffline() === true);
  }

  async handle(
    request: ResearchLibraryRequest,
    signal?: AbortSignal,
  ): Promise<ResearchLibraryResult> {
    await this.store.load();
    switch (request.op) {
      case "listPapers":
        return { op: request.op, papers: await this.list(request.query) };
      case "searchRemotePapers": {
        // Explicit submit only: one bounded metadata request, nothing stored; network() refuses
        // offline before any client is built.
        const found = await searchRemotePapers(await this.network(), request.source, request.query, signal);
        const candidates = found.map((candidate) => {
          const existing = this.findByArxiv(candidate.arxivId);
          return existing ? { ...candidate, inLibrary: true, libraryPaperId: existing.id } : candidate;
        });
        return { op: request.op, candidates };
      }
      case "getPaper":
        return { op: request.op, detail: await this.detail(request.paperId) };
      case "addPaperByArxiv": {
        const arxivId = normalizeArxivId(request.arxivId);
        if (!arxivId)
          throw new Error("Enter an arXiv ID such as 1706.03762 (a version like v2 is allowed).");
        const existing = this.findByArxiv(arxivId);
        if (existing) return { op: request.op, paper: existing, alreadyPresent: true };
        const admission = await fetchArxivPaper(
          await this.network(),
          arxivId,
          request.arxivId,
          "arxiv",
          request,
          signal,
        );
        return { op: request.op, ...(await this.admit(admission, signal)) };
      }
      case "addPaperByUrl": {
        assertPublicHttpsUrl(request.url);
        const classified = classifyPaperUrl(request.url);
        if (classified.kind === "generic") {
          const existing = this.store.all().find((paper) => paper.enteredSource === request.url);
          if (existing) return { op: request.op, paper: existing, alreadyPresent: true };
          return {
            op: request.op,
            ...(await this.admit(
              await fetchGenericPaper(
                await this.network(),
                classified.url,
                request,
                RESEARCH_PAPER_MAX_TEXT_CHARS,
                signal,
              ),
              signal,
            )),
          };
        }
        const existing = this.findByArxiv(classified.arxivId);
        if (existing) return { op: request.op, paper: existing, alreadyPresent: true };
        const admission = await fetchArxivPaper(
          await this.network(),
          classified.arxivId,
          request.url,
          classified.kind === "huggingface" ? "huggingface" : "arxiv",
          request,
          signal,
        );
        return { op: request.op, ...(await this.admit(admission, signal)) };
      }
      case "addPaperFromFile":
        return { op: request.op, ...(await this.addFromFile(request, signal)) };
      case "updatePaperNotes": {
        const paper = this.require(request.paperId);
        const updated: ResearchPaper = researchPaperSchema.parse({
          ...paper,
          notes: request.notes,
          ...(request.enteredLicense !== undefined
            ? { enteredLicense: request.enteredLicense || undefined }
            : {}),
          updatedAtMs: this.now(),
        });
        await this.store.save(updated);
        return { op: request.op, paper: updated };
      }
      case "deletePaper": {
        const paper = this.require(request.paperId);
        await this.store.remove(paper.id);
        await rm(this.store.paperDirectory(paper.id), { recursive: true, force: true });
        return { op: request.op, paperId: paper.id };
      }
      case "linkPaper": {
        const paper = this.require(request.paperId);
        if (
          paper.links.some(
            (link) => link.targetKind === request.targetKind && link.targetId === request.targetId,
          )
        )
          throw new Error("This paper is already linked to that record.");
        const label = await this.options.resolveLinkTarget(request.targetKind, request.targetId);
        if (!label)
          throw new Error(
            "That record is not in the library, so the paper cannot be linked to it.",
          );
        const updated: ResearchPaper = researchPaperSchema.parse({
          ...paper,
          links: [
            ...paper.links,
            {
              targetKind: request.targetKind,
              targetId: request.targetId,
              label: label.slice(0, 512),
              createdAt: this.now(),
            },
          ],
          updatedAtMs: this.now(),
        });
        await this.store.save(updated);
        return { op: request.op, paper: updated };
      }
      case "unlinkPaper": {
        const paper = this.require(request.paperId);
        const updated: ResearchPaper = researchPaperSchema.parse({
          ...paper,
          links: paper.links.filter(
            (link) =>
              !(link.targetKind === request.targetKind && link.targetId === request.targetId),
          ),
          updatedAtMs: this.now(),
        });
        await this.store.save(updated);
        return { op: request.op, paper: updated };
      }
    }
  }

  /** Main's reverse link index for Train rows; a local read, never a fetch. */
  async linkIndex(): Promise<ResearchPaperLinkIndexEntry[]> {
    await this.store.load();
    return researchLinkIndex(this.store.all());
  }

  private findByArxiv(arxivId: string): ResearchPaper | undefined {
    const base = arxivBaseId(arxivId);
    return this.store.all().find((paper) => paper.arxivId && arxivBaseId(paper.arxivId) === base);
  }

  private async addFromFile(
    request: Extract<ResearchLibraryRequest, { op: "addPaperFromFile" }>,
    signal?: AbortSignal,
  ): Promise<{ paper: ResearchPaper; alreadyPresent: boolean }> {
    const info = await lstat(request.path).catch(() => undefined);
    if (!info || info.isSymbolicLink() || !info.isFile())
      throw new Error("Choose a regular PDF file (symbolic links are not copied).");
    if (!request.path.toLowerCase().endsWith(".pdf"))
      throw new Error("Choose a file whose name ends in .pdf.");
    if (info.size <= 0 || info.size > RESEARCH_PAPER_MAX_FILE_BYTES)
      throw new Error("The PDF must be between 1 byte and 64 MiB.");
    const bytes = await readFile(request.path);
    assertPdfBytes(bytes, "application/pdf");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const existing = this.store.all().find((paper) => paper.fileSHA256 === sha256);
    if (existing) return { paper: existing, alreadyPresent: true };
    return this.admit(
      {
        metadata: {},
        sourceKind: "local-file",
        enteredSource: basename(request.path),
        pdfBytes: bytes,
        entered: request,
      },
      signal,
    );
  }

  /** Publishes file, text and index entry together; a failure before the index write stores nothing. */
  private async admit(
    admission: PaperAdmission,
    signal?: AbortSignal,
  ): Promise<{ paper: ResearchPaper; alreadyPresent: boolean }> {
    if (this.store.size >= RESEARCH_PAPER_MAX_PAPERS)
      throw new Error(
        "The research library has reached its 1,000-paper limit. Existing papers are preserved.",
      );
    if (admission.pdfBytes) {
      const sha256 = createHash("sha256").update(admission.pdfBytes).digest("hex");
      const existing = this.store.all().find((paper) => paper.fileSHA256 === sha256);
      if (existing) return { paper: existing, alreadyPresent: true };
    }
    const id = randomUUID();
    const directory = this.store.paperDirectory(id);
    await ensurePrivateDirectory(this.root);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      let fileSHA256: string | undefined;
      let localPdfPath: string | undefined;
      let extraction: ResearchPaper["extraction"] = {
        status: "unavailable",
        method: "none",
        reason: "This paper has no stored file to extract text from.",
        chars: 0,
        truncated: false,
      };
      if (admission.pdfBytes) {
        localPdfPath = join(directory, "paper.pdf");
        await writeFile(localPdfPath, admission.pdfBytes, { flag: "wx", mode: 0o600 });
        fileSHA256 = await hashFile(localPdfPath);
        extraction = await extractStoredPdfText(this.options.extractPdfText, localPdfPath, signal);
      } else if (admission.htmlText) {
        extraction = {
          status: "ok",
          method: "html",
          chars: admission.htmlText.text.length,
          truncated: admission.htmlText.truncated,
        };
        await writeFile(join(directory, "text.txt"), admission.htmlText.text, {
          flag: "wx",
          mode: 0o600,
        });
      }
      const retrievedAt = this.now();
      const paper: ResearchPaper = researchPaperSchema.parse({
        id,
        sourceKind: admission.sourceKind,
        enteredSource: admission.enteredSource.slice(0, 2048),
        // Fetched fields win; entered fields fill only what the source did not state. Never guessed.
        ...(admission.metadata.sourceUrl ? { sourceUrl: admission.metadata.sourceUrl } : {}),
        ...(admission.metadata.pdfUrl ? { pdfUrl: admission.metadata.pdfUrl } : {}),
        ...(admission.metadata.arxivId ? { arxivId: admission.metadata.arxivId } : {}),
        ...(admission.metadata.doi ? { doi: admission.metadata.doi } : {}),
        ...((admission.metadata.title ?? admission.entered.title)
          ? { title: (admission.metadata.title ?? admission.entered.title)!.slice(0, 2000) }
          : {}),
        ...((admission.metadata.authors ?? admission.entered.authors)?.length
          ? { authors: (admission.metadata.authors ?? admission.entered.authors)!.slice(0, 200) }
          : {}),
        ...(admission.metadata.abstract
          ? { abstract: admission.metadata.abstract.slice(0, 20_000) }
          : {}),
        ...(admission.metadata.publishedAt ? { publishedAt: admission.metadata.publishedAt } : {}),
        ...(admission.metadata.updatedAt ? { updatedAt: admission.metadata.updatedAt } : {}),
        ...(admission.metadata.categories?.length
          ? { categories: admission.metadata.categories }
          : {}),
        ...(admission.metadata.journalRef ? { journalRef: admission.metadata.journalRef } : {}),
        ...(admission.metadata.comment ? { comment: admission.metadata.comment } : {}),
        ...(admission.metadata.fetchedLicense
          ? { fetchedLicense: admission.metadata.fetchedLicense.slice(0, 512) }
          : {}),
        ...(admission.entered.license
          ? { enteredLicense: admission.entered.license.slice(0, 512) }
          : {}),
        retrievedAt,
        ...(fileSHA256
          ? { fileSHA256, fileBytes: admission.pdfBytes!.byteLength, localPdfPath }
          : {}),
        extraction,
        notes: admission.entered.notes ?? "",
        links: [],
        createdAt: retrievedAt,
        updatedAtMs: retrievedAt,
      });
      await this.store.save(paper);
      return { paper, alreadyPresent: false };
    } catch (error) {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async list(query?: string) {
    const needle = (query ?? "").trim().toLowerCase();
    const sorted = this.store.all();
    if (!needle) return sorted.slice(0, 100).map((paper) => ({ paper }));
    const results: { paper: ResearchPaper; excerpt?: string }[] = [];
    for (const paper of sorted) {
      if (paperMatchesMetadata(paper, needle)) {
        results.push({ paper });
      } else {
        const text = await readFile(
          join(this.store.paperDirectory(paper.id), "text.txt"),
          "utf8",
        ).catch(() => "");
        const excerpt = text ? paperTextExcerpt(text, needle) : undefined;
        if (excerpt) results.push({ paper, excerpt });
      }
      if (results.length >= 100) break;
    }
    return results;
  }

  private async detail(paperId: string) {
    const paper = this.require(paperId);
    const text = await readFile(
      join(this.store.paperDirectory(paper.id), "text.txt"),
      "utf8",
    ).catch(() => "");
    let fileProblem: string | undefined;
    if (paper.localPdfPath && paper.fileSHA256) {
      const actual = await hashFile(paper.localPdfPath).catch(() => undefined);
      if (!actual)
        fileProblem =
          "The stored PDF copy is missing. Orvlet does not fetch it again automatically.";
      else if (actual !== paper.fileSHA256)
        fileProblem = "The stored PDF copy no longer matches the hash recorded when it was added.";
    }
    return { paper, text, ...(fileProblem ? { fileProblem } : {}) };
  }

  private require(paperId: string): ResearchPaper {
    const paper = this.store.get(paperId);
    if (!paper) throw new Error("This paper is no longer in the research library.");
    return paper;
  }

  private async network(): Promise<ResearchLibraryNetwork> {
    if (this.isOffline())
      throw new Error(
        "Fetching a paper is unavailable while Work offline is on. Local papers remain available.",
      );
    return this.options.createNetwork();
  }
}
