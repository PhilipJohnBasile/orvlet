// Repository review rules for Review changes (specs/change-review.md, "Repository review rules"):
// the review-rules sections of the workspace's AGENTS.md chain, read only when the user explicitly
// trusted the folder. An untrusted, undecided or unreadable trust state contributes no rule and no
// instruction file is read for rules. Logs carry counts and the status, never rule text.
import { open } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import type { Logger } from "@orvlet/contracts";
import { findWorkspaceInstructionFiles } from "@orvlet/adapters";
import { collectChangeReviewRules, type ChangeReviewRules } from "@orvlet/shared/change-review";
import { folderTrustKey, isFolderTrustedForLanguageServers } from "@orvlet/shared/folder-trust";
import { loadFolderTrustSnapshot, resolveFolderTrustFilePath } from "./folder-trust-hook-policy.js";

/** One instruction file read for rules (the instruction loader's own per-file cap). */
const RULES_FILE_MAX_BYTES = 100 * 1024;

export interface LoadChangeReviewRulesInput {
  /** The folder the reviewer reads (the session's workspace root). */
  workspaceRoot: string;
  workspacePath: string;
  workspaceIdentity?: string;
  env: NodeJS.ProcessEnv;
  logger?: Pick<Logger, "info" | "warn">;
  /** Tests replace the instruction-file discovery. */
  findInstructionFiles?: (workingDirectory: string) => Promise<Array<{ filePath: string }>>;
}

async function readBounded(path: string): Promise<string> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(RULES_FILE_MAX_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

function shownSource(workspaceRoot: string, filePath: string): string {
  const rel = relative(workspaceRoot, filePath);
  return rel && !isAbsolute(rel) ? rel : filePath;
}

function emptyRules(status: ChangeReviewRules["status"]): ChangeReviewRules {
  return { status, rules: [], sources: [], droppedCount: 0 };
}

export async function loadChangeReviewRules(input: LoadChangeReviewRulesInput): Promise<ChangeReviewRules> {
  let trusted = false;
  try {
    const snapshot = await loadFolderTrustSnapshot(resolveFolderTrustFilePath(input.env));
    // An explicit `trusted` decision, failing closed like project fork profiles and language servers.
    trusted = isFolderTrustedForLanguageServers({
      file: snapshot.file,
      readError: snapshot.readError,
      keys: [
        folderTrustKey({
          workspacePath: input.workspacePath,
          ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
        }),
        input.workspacePath,
      ],
    });
  } catch {
    trusted = false;
  }
  if (!trusted) {
    input.logger?.info("Review rules ignored in an untrusted folder", {
      event: "change_review.rules_untrusted",
      module: "bootstrap.change_review_rules",
    });
    return emptyRules("untrusted");
  }
  try {
    const located = await (input.findInstructionFiles ?? findWorkspaceInstructionFiles)(input.workspaceRoot);
    const files: Array<{ source: string; markdown: string }> = [];
    for (const file of located) {
      files.push({ source: shownSource(input.workspaceRoot, file.filePath), markdown: await readBounded(file.filePath) });
    }
    const collected = collectChangeReviewRules(files);
    input.logger?.info("Review rules loaded", {
      event: "change_review.rules_loaded",
      module: "bootstrap.change_review_rules",
      fileCount: files.length,
      ruleCount: collected.rules.length,
      droppedCount: collected.droppedCount,
    });
    return { status: collected.rules.length > 0 ? "applied" : "none", ...collected };
  } catch (error) {
    input.logger?.warn("Review rules could not be read; none are used", {
      event: "change_review.rules_read_failed",
      module: "bootstrap.change_review_rules",
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return emptyRules("unavailable");
  }
}
