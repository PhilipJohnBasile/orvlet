/**
 * Model Lab research library (specs/model-lab-research-library.md, ledger row 1613): pure schemas and
 * rules shared by Main and the UI. Bibliographic metadata is stored exactly as fetched or entered and
 * is immutable after admission; only notes, the user-entered license override and links change.
 */
import { z } from "zod";

export const RESEARCH_PAPER_MAX_FILE_BYTES = 64 * 1024 * 1024;
export const RESEARCH_PAPER_MAX_TEXT_CHARS = 1_000_000;
export const RESEARCH_PAPER_MAX_PAPERS = 1000;

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const paperIdSchema = z.string().uuid();
const enteredText = (max: number) => z.string().trim().max(max).optional();
const httpsUrlSchema = z
  .string()
  .trim()
  .min(8)
  .max(2048)
  .refine((value) => value.startsWith("https://"), "Use an https:// URL.");

/** New-style (`YYMM.NNNNN`, optional version) or old-style (`archive/NNNNNNN`) arXiv identifier. */
export function normalizeArxivId(value: string): string | undefined {
  const trimmed = value.trim().replace(/^arXiv:/iu, "");
  const modern = /^(\d{4}\.\d{4,5})(v\d{1,3})?$/u.exec(trimmed);
  if (modern) return `${modern[1]}${modern[2] ?? ""}`;
  const legacy = /^([a-z][a-z0-9.-]*\/\d{7})(v\d{1,3})?$/u.exec(trimmed.toLowerCase());
  return legacy ? `${legacy[1]}${legacy[2] ?? ""}` : undefined;
}

/** The version-free identity of an arXiv ID, used to dedupe v1/v2 adds of one paper. */
export function arxivBaseId(arxivId: string): string {
  return arxivId.replace(/v\d{1,3}$/u, "");
}

export type PaperSourceClassification =
  | { kind: "arxiv"; arxivId: string }
  | { kind: "huggingface"; arxivId: string; url: string }
  | { kind: "generic"; url: string };

/** Classifies an entered URL without fetching anything; throws one actionable message. */
export function classifyPaperUrl(raw: string): PaperSourceClassification {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("Enter a valid https:// URL.");
  }
  if (url.protocol !== "https:") throw new Error("Paper URLs must use https://.");
  const host = url.hostname.toLowerCase().replace(/^www\./u, "");
  if (host === "arxiv.org" || host === "export.arxiv.org") {
    const match = /\/(?:abs|pdf)\/(.+?)(?:\.pdf)?$/u.exec(url.pathname);
    const arxivId = match ? normalizeArxivId(decodeURIComponent(match[1]!)) : undefined;
    if (!arxivId)
      throw new Error(
        "This arXiv URL does not name a paper. Use the abs or pdf URL, or paste the arXiv ID.",
      );
    return { kind: "arxiv", arxivId };
  }
  if (host === "huggingface.co" || host === "hf.co") {
    const match = /^\/papers\/([^/]+)\/?$/u.exec(url.pathname);
    const arxivId = match ? normalizeArxivId(decodeURIComponent(match[1]!)) : undefined;
    if (!arxivId)
      throw new Error(
        "This Hugging Face papers URL does not carry an arXiv ID. Orvlet adds Hugging Face papers through their arXiv record; paste the arXiv ID instead.",
      );
    return { kind: "huggingface", arxivId, url: url.toString() };
  }
  return { kind: "generic", url: url.toString() };
}

export const paperSourceKindSchema = z.enum(["arxiv", "huggingface", "url", "local-file"]);
export type PaperSourceKind = z.infer<typeof paperSourceKindSchema>;

export const paperLinkTargetKindSchema = z.enum(["dataset", "model", "adapter", "training-job", "evaluation"]);
export type PaperLinkTargetKind = z.infer<typeof paperLinkTargetKindSchema>;

/**
 * The label of an evaluation-result link target: one Model Lab evaluation record (rows 1614-1615,
 * `ModelEvaluationRecord`) naming its metric, value, evaluation set and the evaluated artifact.
 */
export function paperEvaluationLinkLabel(record: {
  metricName: string;
  metric: { status: "measured"; value: number } | { status: "missing"; reason: string };
  evaluationSetVersion: string;
  artifactId: string;
}): string {
  const value = record.metric.status === "measured" ? String(Number(record.metric.value.toPrecision(6))) : "not measured";
  return `${record.metricName} ${value} on ${record.evaluationSetVersion} · ${record.artifactId}`.slice(0, 512);
}

export const paperLinkSchema = z.object({
  targetKind: paperLinkTargetKindSchema,
  targetId: z.string().min(1).max(2048),
  /** The target owner's label at link time; kept when the target later disappears. */
  label: z.string().min(1).max(512),
  createdAt: z.number().nonnegative(),
});
export type PaperLink = z.infer<typeof paperLinkSchema>;

export const paperExtractionSchema = z.object({
  status: z.enum(["ok", "unavailable", "failed"]),
  method: z.enum(["pdf-text", "html", "none"]).optional(),
  reason: z.string().max(500).optional(),
  chars: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type PaperExtraction = z.infer<typeof paperExtractionSchema>;

/** One stored paper. Absent fields were absent in the fetched source and the form; never guessed. */
export const researchPaperSchema = z.object({
  id: paperIdSchema,
  sourceKind: paperSourceKindSchema,
  /** The URL or ID the user entered (for a local file, its original filename). */
  enteredSource: z.string().min(1).max(2048),
  sourceUrl: httpsUrlSchema.optional(),
  pdfUrl: httpsUrlSchema.optional(),
  arxivId: z.string().max(64).optional(),
  doi: z.string().max(256).optional(),
  title: z.string().max(2000).optional(),
  authors: z.array(z.string().min(1).max(256)).max(200).optional(),
  abstract: z.string().max(20_000).optional(),
  publishedAt: z.string().max(80).optional(),
  updatedAt: z.string().max(80).optional(),
  categories: z.array(z.string().max(64)).max(32).optional(),
  journalRef: z.string().max(512).optional(),
  comment: z.string().max(2000).optional(),
  /** License exactly as the fetched source stated it. */
  fetchedLicense: z.string().max(512).optional(),
  /** License/terms exactly as the user entered them; never overwrites the fetched value. */
  enteredLicense: z.string().max(512).optional(),
  retrievedAt: z.number().nonnegative(),
  fileSHA256: sha256Schema.optional(),
  fileBytes: z.number().int().positive().max(RESEARCH_PAPER_MAX_FILE_BYTES).optional(),
  localPdfPath: z.string().startsWith("/").max(4096).optional(),
  extraction: paperExtractionSchema,
  notes: z.string().max(20_000),
  links: z.array(paperLinkSchema).max(200),
  createdAt: z.number().nonnegative(),
  updatedAtMs: z.number().nonnegative(),
});
export type ResearchPaper = z.infer<typeof researchPaperSchema>;

/** A list row: the record without full text, plus a search excerpt when a query matched the text. */
export interface ResearchPaperSummary {
  readonly paper: ResearchPaper;
  readonly excerpt?: string;
}

export interface ResearchPaperDetail {
  readonly paper: ResearchPaper;
  readonly text: string;
  /** Set when the stored copy is missing or no longer matches its recorded hash. Never repaired by fetching. */
  readonly fileProblem?: string;
}

export const paperSearchSourceSchema = z.enum(["arxiv", "huggingface"]);
export type PaperSearchSource = z.infer<typeof paperSearchSourceSchema>;

/**
 * One ephemeral remote-search candidate: only fields the source stated, plus the local library
 * annotation. Candidates are never persisted; adding one re-runs the normal admission.
 */
export interface RemotePaperCandidate {
  readonly arxivId: string;
  readonly title?: string;
  readonly authors?: readonly string[];
  readonly abstract?: string;
  readonly publishedAt?: string;
  readonly sourceUrl: string;
  readonly pdfUrl?: string;
  readonly inLibrary: boolean;
  readonly libraryPaperId?: string;
}

export const RESEARCH_PAPER_SEARCH_MAX_RESULTS = 20;

export const researchLibraryRequestSchemas = [
  z.object({ op: z.literal("listPapers"), query: z.string().trim().max(200).optional() }).strict(),
  z
    .object({
      op: z.literal("searchRemotePapers"),
      source: paperSearchSourceSchema,
      query: z.string().trim().min(2).max(200),
    })
    .strict(),
  z
    .object({
      op: z.literal("addPaperByArxiv"),
      arxivId: z.string().trim().min(5).max(64),
      license: enteredText(512),
      notes: enteredText(20_000),
    })
    .strict(),
  z
    .object({
      op: z.literal("addPaperByUrl"),
      url: httpsUrlSchema,
      title: enteredText(2000),
      authors: z.array(z.string().trim().min(1).max(256)).max(200).optional(),
      license: enteredText(512),
      notes: enteredText(20_000),
    })
    .strict(),
  z
    .object({
      op: z.literal("addPaperFromFile"),
      path: z.string().min(1).max(4096).startsWith("/"),
      title: enteredText(2000),
      authors: z.array(z.string().trim().min(1).max(256)).max(200).optional(),
      license: enteredText(512),
      notes: enteredText(20_000),
    })
    .strict(),
  z.object({ op: z.literal("getPaper"), paperId: paperIdSchema }).strict(),
  z
    .object({
      op: z.literal("updatePaperNotes"),
      paperId: paperIdSchema,
      notes: z.string().max(20_000),
      enteredLicense: z.string().trim().max(512).optional(),
    })
    .strict(),
  z.object({ op: z.literal("deletePaper"), paperId: paperIdSchema }).strict(),
  z
    .object({
      op: z.literal("linkPaper"),
      paperId: paperIdSchema,
      targetKind: paperLinkTargetKindSchema,
      targetId: z.string().trim().min(1).max(2048),
    })
    .strict(),
  z
    .object({
      op: z.literal("unlinkPaper"),
      paperId: paperIdSchema,
      targetKind: paperLinkTargetKindSchema,
      targetId: z.string().trim().min(1).max(2048),
    })
    .strict(),
] as const;

export const researchLibraryRequestSchema = z.discriminatedUnion(
  "op",
  researchLibraryRequestSchemas,
);
export type ResearchLibraryRequest = z.infer<typeof researchLibraryRequestSchema>;

export type ResearchLibraryResult =
  | { op: "listPapers"; papers: readonly ResearchPaperSummary[] }
  | { op: "searchRemotePapers"; candidates: readonly RemotePaperCandidate[] }
  | {
      op: "addPaperByArxiv" | "addPaperByUrl" | "addPaperFromFile";
      paper: ResearchPaper;
      alreadyPresent: boolean;
    }
  | { op: "getPaper"; detail: ResearchPaperDetail }
  | { op: "updatePaperNotes" | "linkPaper" | "unlinkPaper"; paper: ResearchPaper }
  | { op: "deletePaper"; paperId: string };

/** Main's reverse link index for the Train tab's job and adapter rows (read-only projection). */
export interface ResearchPaperLinkIndexEntry {
  readonly paperId: string;
  readonly title?: string;
  readonly enteredSource: string;
  readonly targetKind: PaperLinkTargetKind;
  readonly targetId: string;
}

export function researchLinkIndex(papers: readonly ResearchPaper[]): ResearchPaperLinkIndexEntry[] {
  return papers.flatMap((paper) =>
    paper.links.map((link) => ({
      paperId: paper.id,
      ...(paper.title ? { title: paper.title } : {}),
      enteredSource: paper.enteredSource,
      targetKind: link.targetKind,
      targetId: link.targetId,
    })),
  );
}

const EXCERPT_CHARS = 240;

/** A bounded excerpt around the first case-insensitive match, or undefined when the text has none. */
export function paperTextExcerpt(text: string, query: string): string | undefined {
  const needle = query.trim().toLowerCase();
  if (!needle) return undefined;
  const index = text.toLowerCase().indexOf(needle);
  if (index < 0) return undefined;
  const start = Math.max(0, index - 80);
  const excerpt = text
    .slice(start, start + EXCERPT_CHARS)
    .replace(/\s+/gu, " ")
    .trim();
  return `${start > 0 ? "…" : ""}${excerpt}${start + EXCERPT_CHARS < text.length ? "…" : ""}`;
}

/** Whether a paper's metadata/notes (not its stored text) matches a normalized lowercase query. */
export function paperMatchesMetadata(paper: ResearchPaper, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const haystack = [
    paper.title ?? "",
    ...(paper.authors ?? []),
    paper.abstract ?? "",
    paper.arxivId ?? "",
    paper.doi ?? "",
    paper.enteredSource,
    paper.notes,
    ...(paper.categories ?? []),
  ]
    .join("\n")
    .toLowerCase();
  return haystack.includes(normalizedQuery);
}
