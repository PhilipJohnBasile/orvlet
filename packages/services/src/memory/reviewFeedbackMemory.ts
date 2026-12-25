// Pull-request review feedback as project memory, Local Host side (row 1714;
// specs/review-feedback-memory.md): on the user's explicit request, read a pull request's resolved
// review threads through the existing GitHub adapter, bind each first comment to the definition it
// addressed (the code map's Tree-sitter parser on the file at the commented commit) and to that
// definition's text at the pull request's head, and hand the bindings the user confirmed to the CLI
// memory store (`memory/revise` `retainReviewFeedback`). Nothing is saved without that confirmation.
import { createHash } from "node:crypto";
import { basename, dirname } from "node:path";
import {
  REVIEW_FEEDBACK_BODY_MAX_CHARS,
  REVIEW_FEEDBACK_MAX_COMMENTS,
  reviewFeedbackBindingSchema,
  reviewSymbolText,
  type GitHubPullRequestReviewThreads,
  type GitHubResult,
  type OrvletMemoryReviseResult,
  type OrvletMemoryRevision,
  type ReviewFeedbackBinding,
  type ReviewFeedbackPreview,
} from "@orvlet/shared";
import { codeMapLanguageFor } from "../code-map/codeMapIndexer.js";
import type { CodeMapParser, ExtractedDefinition } from "../code-map/codeMapParser.js";
import type { GitCommandProvider } from "../git/providers/gitCommandProvider.js";
import { projectMemoryDir } from "./projectHistoryHost.js";

export interface ReviewFeedbackTarget {
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface ReviewFeedbackMemoryHost {
  preview(request: ReviewFeedbackTarget & { pullRequest: number }): Promise<ReviewFeedbackPreview>;
  save(request: ReviewFeedbackTarget & { bindings: ReviewFeedbackBinding[] }): Promise<OrvletMemoryReviseResult>;
}

export class ReviewFeedbackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReviewFeedbackError";
  }
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function qualified(definitions: readonly ExtractedDefinition[], index: number): string {
  const parts: string[] = [];
  for (let current: number | undefined = index; current !== undefined; current = definitions[current]?.parent) parts.unshift(definitions[current]!.name);
  return parts.join(".");
}

function innermost(definitions: readonly ExtractedDefinition[], line: number): number | undefined {
  let best: number | undefined;
  definitions.forEach((definition, index) => {
    if (definition.line > line || definition.endLine < line) return;
    if (best === undefined || definition.endLine - definition.line <= definitions[best]!.endLine - definitions[best]!.line) best = index;
  });
  return best;
}

function isRemote(target: ReviewFeedbackTarget): boolean {
  return Boolean(target.workspaceIdentity?.trim().startsWith("remote:"));
}

export function createReviewFeedbackMemoryHost(options: {
  github: { getReviewThreads(request: { workspacePath: string; number: number }): Promise<GitHubResult<GitHubPullRequestReviewThreads>> };
  git: GitCommandProvider;
  createParser: () => Promise<CodeMapParser>;
  dataRoot: () => string;
  revise(params: { workspaceId: string; revision: OrvletMemoryRevision }): Promise<OrvletMemoryReviseResult>;
}): ReviewFeedbackMemoryHost {
  const git = async (cwd: string, args: string[]) => await options.git.run({ cwd, args, trust: "read", timeoutMs: 30_000, maxOutputBytes: 4 * 1024 * 1024 });

  return {
    async preview(request) {
      if (isRemote(request)) throw new ReviewFeedbackError("Review feedback memory works for local projects only.");
      if (!Number.isSafeInteger(request.pullRequest) || request.pullRequest <= 0) throw new ReviewFeedbackError("Enter a pull request number.");
      const top = await git(request.workspacePath, ["rev-parse", "--show-toplevel"]);
      if (top.exitCode !== 0) throw new ReviewFeedbackError("This project is not a Git repository.");
      const root = top.stdout.trim();
      const read = await options.github.getReviewThreads({ workspacePath: request.workspacePath, number: request.pullRequest });
      if (!read.ok) throw new ReviewFeedbackError(read.error.message);
      const remote = await git(request.workspacePath, ["remote", "get-url", "origin"]);
      const match = /github[^/:]*[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\s*$/u.exec(remote.stdout.trim());
      const repository = match ? `${match[1]}/${match[2]}` : "unknown/unknown";
      const host = /^(?:https?:\/\/|git@)([^/:]+)/u.exec(remote.stdout.trim())?.[1] ?? "github.com";
      const { headCommit, threads } = read.value;
      const parser = await options.createParser();
      const fileAt = async (commit: string, path: string): Promise<string | undefined> => {
        const result = await git(root, ["cat-file", "-p", `${commit}:${path}`]);
        return result.exitCode === 0 && !result.outputTruncated ? result.stdout : undefined;
      };
      const bindings: ReviewFeedbackBinding[] = [];
      const skipped: ReviewFeedbackPreview["skipped"] = [];
      let unresolvedThreads = 0;
      try {
        for (const thread of threads) {
          if (!thread.isResolved) {
            unresolvedThreads += 1;
            continue;
          }
          const comment = thread.comment;
          const base = { ...(comment?.url ? { url: comment.url } : {}), path: thread.path };
          if (!comment || !comment.author || !comment.body.trim() || !comment.originalCommit || thread.originalLine === null) {
            skipped.push({ ...base, reason: "The thread has no readable first comment on a line." });
            continue;
          }
          if (bindings.length >= REVIEW_FEEDBACK_MAX_COMMENTS) {
            skipped.push({ ...base, reason: `More than ${REVIEW_FEEDBACK_MAX_COMMENTS} resolved threads; save these first.` });
            continue;
          }
          const language = codeMapLanguageFor(thread.path);
          if (!language) {
            skipped.push({ ...base, reason: "The file is not in a language the code map reads (TypeScript, JavaScript, Python, Rust, Java)." });
            continue;
          }
          const commented = await fileAt(comment.originalCommit, thread.path);
          if (commented === undefined) {
            skipped.push({ ...base, reason: `Commit ${comment.originalCommit.slice(0, 12)} is not in this clone; fetch the pull request first.` });
            continue;
          }
          const before = await parser.parse(commented, language);
          const at = innermost(before.definitions, thread.originalLine);
          if (at === undefined) {
            skipped.push({ ...base, reason: `Line ${thread.originalLine} is not inside a definition.` });
            continue;
          }
          const name = qualified(before.definitions, at);
          const head = await fileAt(headCommit, thread.path);
          if (head === undefined) {
            skipped.push({ ...base, reason: `The file is not in the pull request's head commit ${headCommit.slice(0, 12)} in this clone.` });
            continue;
          }
          const after = await parser.parse(head, language);
          const index = after.definitions.findIndex((definition, position) => qualified(after.definitions, position) === name && definition.kind === before.definitions[at]!.kind);
          if (index < 0) {
            skipped.push({ ...base, reason: `${name} no longer exists at the pull request's head.` });
            continue;
          }
          const definition = after.definitions[index]!;
          const lines = head.replace(/\r\n?/gu, "\n").split("\n");
          const binding = reviewFeedbackBindingSchema.safeParse({
            version: 1,
            repository,
            host,
            pullRequest: request.pullRequest,
            commentId: comment.id || sha256(comment.url).slice(0, 16),
            url: comment.url,
            author: comment.author,
            ...(thread.resolvedBy ? { resolvedBy: thread.resolvedBy } : {}),
            body: comment.body.trim().slice(0, REVIEW_FEEDBACK_BODY_MAX_CHARS),
            commit: headCommit,
            commentedCommit: comment.originalCommit,
            root,
            path: thread.path,
            line: thread.originalLine,
            symbol: {
              name,
              kind: definition.kind,
              signature: (lines[definition.line - 1] ?? "").trim().slice(0, 300) || name,
              startLine: definition.line,
              endLine: definition.endLine,
              sha256: sha256(reviewSymbolText(lines, definition.line, definition.endLine)),
            },
          });
          if (binding.success) bindings.push(binding.data);
          else skipped.push({ ...base, reason: `The comment could not be bound: ${binding.error.issues[0]?.message ?? "invalid"}.` });
        }
      } finally {
        parser.dispose();
      }
      return { repository, pullRequest: request.pullRequest, ...(read.value.title ? { title: read.value.title } : {}), headCommit, bindings, skipped, unresolvedThreads };
    },

    async save(request) {
      if (isRemote(request)) throw new ReviewFeedbackError("Review feedback memory works for local projects only.");
      const bindings = request.bindings.map((binding) => reviewFeedbackBindingSchema.parse(binding));
      if (bindings.length === 0) throw new ReviewFeedbackError("Choose at least one comment to save.");
      // The project's memory folder id, exactly as the CLI names it (`<slug>-<16 hex>`).
      const folder = basename(dirname(projectMemoryDir(options.dataRoot(), request)));
      return await options.revise({ workspaceId: folder, revision: { action: "retainReviewFeedback", bindings } });
    },
  };
}
