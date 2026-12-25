// The Settings → Code map status view (specs/code-map.md, "Interface: Settings → Code map"): built
// from the loaded index and the current job alone; never reads project files.
import type { CodeMapIndexState, CodeMapLanguage, CodeMapStatusView } from "@orvlet/shared";
import type { CachedIndex } from "./codeMapProjectFile.js";

const MAX_SKIPPED_IN_VIEW = 200;

export interface CodeMapJobStatus {
  state: "queued" | "building" | "built" | "failed";
  error?: string;
  progress?: { processedFiles: number; totalFiles: number };
}

export async function buildCodeMapStatusView(
  deps: {
    loadIndex(key: string): Promise<CachedIndex | undefined>;
    jobFor(key: string): CodeMapJobStatus | undefined;
    embeddingIdentity(): Promise<string | undefined>;
  },
  project: { key: string; root: string },
): Promise<CodeMapStatusView> {
  const cached = await deps.loadIndex(project.key);
  const index = cached?.index;
  const job = deps.jobFor(project.key);
  const identity = await deps.embeddingIdentity();
  const languages: Partial<Record<CodeMapLanguage, number>> = {};
  let definitionCount = 0;
  let referenceCount = 0;
  for (const file of index?.files ?? []) {
    languages[file.language] = (languages[file.language] ?? 0) + 1;
    definitionCount += file.definitions.length;
    referenceCount += Object.keys(file.references).length;
  }
  const state: CodeMapIndexState =
    job && job.state !== "built" ? job.state : index ? "built" : "not-built";
  return {
    workspaceKey: project.key,
    root: project.root,
    supported: true,
    state,
    ...(job?.progress && (state === "building" || state === "queued") ? { progress: job.progress } : {}),
    ...(index ? { indexedAt: index.indexedAt } : {}),
    fileCount: index?.files.length ?? 0,
    definitionCount,
    referenceCount,
    chunkCount: index?.chunks.length ?? 0,
    languages,
    skipped: (index?.skipped ?? []).slice(0, MAX_SKIPPED_IN_VIEW),
    skippedCount: index?.skipped.length ?? 0,
    limitReached: index?.limitReached === true,
    ...(job?.state === "failed" && job.error ? { error: job.error } : {}),
    embedding: {
      configured: identity !== undefined,
      ...(identity ? { identity } : {}),
      currentVectors: identity ? (index?.chunks.filter((chunk) => chunk.vectorIdentity === identity && chunk.vector).length ?? 0) : 0,
      ...(index?.embeddingError ? { error: index.embeddingError } : {}),
    },
  };
}
