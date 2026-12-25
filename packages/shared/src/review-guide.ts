// AI-written pull request review guide (row 3047, specs/review-guide.md). Pure: shapes, the parser for the model's
// answer and the rules that make a guide trustworthy: every changed file is covered, stops point at lines that are in
// the pull request, and nothing from a resolved conversation is in it.
import { z } from "zod";
import { parseGitDiffHeaderPaths, parseGitFilePatch } from "./gitReview.js";

export const REVIEW_GUIDE_MAX_STOPS = 40;
export const REVIEW_GUIDE_MAX_CALLS = 20;
export const REVIEW_GUIDE_MAX_EXCERPT_LINES = 30;
export const REVIEW_GUIDE_INSTRUCTIONS_MAX_CHARS = 4_000;
export const REVIEW_GUIDE_MAX_BATCH = 10;
/** Batch limit for agent MCP `write_pull_request_guides` (specs/agent-pr-ci-mcp-tools.md). */
export const REVIEW_GUIDE_MCP_MAX_BATCH = 20;

export interface ReviewGuideRunState {
  runId: string;
  headSha: string;
  status: "running" | "failed";
  startedAt: string;
  finishedAt?: string;
  error?: string;
}

export interface ReviewGuideRunStartOutcome {
  number: number;
  outcome: "started" | "running" | "failed";
  headSha?: string;
  runId?: string;
  detail: string | null;
}

export interface ReviewGuideStop {
  id: string;
  file: string;
  startLine: number;
  endLine: number;
  title: string;
  body: string;
  /** The lines the stop points at, as they were at the guide's head commit. */
  excerpt: string[];
}
export interface ReviewGuideCall {
  id: string;
  file: string;
  line: number;
  title: string;
  /** What only a maintainer can judge (compatibility, intent, risk the diff cannot show). */
  body: string;
  excerpt: string[];
}
export interface ReviewGuideGroup {
  id: string;
  title: string;
  body: string;
  files: string[];
}

export interface ReviewGuide {
  version: 1;
  number: number;
  repository: { host: string; owner: string; repo: string };
  headSha: string;
  baseRefName: string;
  headRefName: string;
  /** True when the pull request's base is another pull request's head: the guide covers this layer only. */
  layer: boolean;
  generatedAt: string;
  /** The review-guide instructions this guide was shaped with. */
  instructions: string;
  summary: string;
  stops: ReviewGuideStop[];
  lookClosely: ReviewGuideCall[];
  /** Mechanical changes, always last; every changed file the stops and calls do not point at lands here. */
  mechanical: ReviewGuideGroup[];
  /** Every changed file of the pull request layer. */
  files: string[];
  /** How many review conversations were left out because they are resolved. */
  omittedResolvedConversations: number;
}

export interface ReviewGuideView {
  guide: ReviewGuide | null;
  /** The pull request's head now; null when it could not be read. */
  currentHeadSha: string | null;
  /** Stops and calls whose lines changed since the guide was written; all of them when the head moved and could not be compared. */
  staleIds: string[];
  /** The head moved since the guide was written. */
  headMoved: boolean;
}

export interface ReviewGuideRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  number: number;
}
export interface ReviewGuideGenerateRequest extends ReviewGuideRequest {
  /** Write a new guide even when a current one exists. */
  rewrite?: boolean;
  /** Review-guide instructions for this guide; remembered for the project. */
  instructions?: string;
}
export interface ReviewGuideBatchRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  numbers: number[];
  instructions?: string;
}
export interface ReviewGuideBatchOutcome {
  number: number;
  status: "written" | "kept" | "failed";
  message: string;
}

const modelStopSchema = z.object({
  file: z.string().min(1).max(1024),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive().optional(),
  title: z.string().min(1).max(160),
  body: z.string().max(2_000).default(""),
});
const modelCallSchema = z.object({
  file: z.string().min(1).max(1024),
  line: z.number().int().positive(),
  title: z.string().min(1).max(160),
  body: z.string().max(2_000).default(""),
});
const modelGroupSchema = z.object({
  title: z.string().min(1).max(160),
  body: z.string().max(2_000).default(""),
  files: z.array(z.string().min(1).max(1024)).max(500),
});
export const modelGuideSchema = z.object({
  summary: z.string().max(4_000).default(""),
  stops: z.array(modelStopSchema).max(REVIEW_GUIDE_MAX_STOPS * 2).default([]),
  lookClosely: z.array(modelCallSchema).max(REVIEW_GUIDE_MAX_CALLS * 2).default([]),
  mechanical: z.array(modelGroupSchema).max(50).default([]),
});
export type ModelGuide = z.infer<typeof modelGuideSchema>;

/** The JSON object in a model answer: bare, or inside a fenced block. Null when there is none. */
export function parseModelGuide(text: string): ModelGuide | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(text);
  const candidate = (fenced?.[1] ?? text).trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = modelGuideSchema.safeParse(JSON.parse(candidate.slice(start, end + 1)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Changed files of a unified diff, in diff order, and the new-side line numbers each file's hunks add or keep. */
export function parseDiffFiles(diff: string): Array<{ path: string; lines: Set<number> }> {
  const files: Array<{ path: string; lines: Set<number> }> = [];
  let block: string[] = [];
  const finishFile = () => {
    if (!block.length) return;
    const header = parseGitDiffHeaderPaths(block[0]!);
    const patch = parseGitFilePatch(block.join("\n"));
    const path = patch?.newPath ?? patch?.oldPath;
    const renamedPaths = patch?.isRename && patch.oldPath && patch.newPath
      && patch.headerLines.some((line) => line.startsWith("rename from "))
      && patch.headerLines.some((line) => line.startsWith("rename to "));
    if (!patch || !path || (!header && !renamedPaths)) throw new Error("Could not read the changed-file paths from the pull request diff.");
    const lines = new Set<number>();
    for (const hunk of patch.hunks) {
      let next = hunk.newStart;
      for (const line of hunk.lines) {
        if (line.kind === "add") lines.add(next++);
        else if (line.kind === "context") next += 1;
      }
    }
    files.push({ path, lines });
  };
  for (const line of diff.split("\n")) {
    if (line === "diff --git" || line.startsWith("diff --git ")) {
      finishFile();
      block = [line];
    } else if (block.length) {
      block.push(line);
    }
  }
  finishFile();
  return files;
}

/** Marks which ids are stale: their excerpt is no longer what `read(file, startLine, endLine)` returns. */
export function staleGuideIds(guide: ReviewGuide, read: ((file: string, startLine: number, endLine: number) => string[] | null) | null): string[] {
  const all = [...guide.stops.map((stop) => ({ id: stop.id, file: stop.file, start: stop.startLine, end: stop.endLine, excerpt: stop.excerpt })), ...guide.lookClosely.map((call) => ({ id: call.id, file: call.file, start: call.line, end: call.line, excerpt: call.excerpt }))];
  if (!read) return all.map((entry) => entry.id);
  return all.filter((entry) => {
    const now = read(entry.file, entry.start, entry.end);
    return now === null || now.join("\n") !== entry.excerpt.join("\n");
  }).map((entry) => entry.id);
}
