import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  gitBranchStackStoreRecordSchema,
  type GitBranchStackStoreRecord,
  type GitBranchStackStoreTransaction,
} from "@orvlet/shared";
import { getOrvletDataRootDir } from "../paths.js";

export interface GitBranchStackScope {
  workspaceKey: string;
  repositoryId: string;
}

export interface GitBranchStackStore {
  withLock<T>(
    scope: GitBranchStackScope,
    action: (transaction: GitBranchStackStoreTransaction) => Promise<T>,
  ): Promise<T>;
  operationWorktreePath(scope: GitBranchStackScope, operationId: string, branch: string): string;
}

const EMPTY_RECORD: GitBranchStackStoreRecord = { version: 1, links: [], operation: null };

function scopeHash(scope: GitBranchStackScope): string {
  return createHash("sha256")
    .update(scope.workspaceKey)
    .update("\0")
    .update(scope.repositoryId)
    .digest("hex");
}

function withoutPaths(record: GitBranchStackStoreRecord): GitBranchStackStoreRecord {
  if (!record.operation) return record;
  return gitBranchStackStoreRecordSchema.parse({
    ...record,
    operation: {
      ...record.operation,
      plan: {
        ...record.operation.plan,
        steps: record.operation.plan.steps.map((step) => ({ ...step, worktreePath: null })),
      },
      worktreePath: null,
      cleanupWorktrees: record.operation.cleanupWorktrees.map((entry) => ({ ...entry, path: "" })),
    },
  });
}

async function readRecord(path: string): Promise<GitBranchStackStoreRecord> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return EMPTY_RECORD;
    throw new Error("Git branch stack metadata could not be read.", { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error("Git branch stack metadata is invalid; the original file was preserved.", {
      cause: error,
    });
  }
  const record = gitBranchStackStoreRecordSchema.safeParse(parsed);
  if (!record.success)
    throw new Error(
      "Git branch stack metadata is unsupported or invalid; the original file was preserved.",
    );
  return record.data;
}

/** Host-only stack metadata and operation journal; keys never persist raw paths or remote identities. */
export function createGitBranchStackStore(
  dataRoot: () => string = getOrvletDataRootDir,
): GitBranchStackStore {
  const filePath = (scope: GitBranchStackScope) =>
    join(dataRoot(), "git-branch-stacks", "v1", `${scopeHash(scope)}.json`);
  return {
    async withLock(scope, action) {
      if (!scope.workspaceKey || !/^[a-f0-9]{64}$/u.test(scope.repositoryId)) {
        throw new Error("The Git branch stack scope is invalid.");
      }
      const path = filePath(scope);
      return await withFileLock(
        path,
        async () =>
          await action({
            read: () => readRecord(path),
            async write(input) {
              const record = withoutPaths(gitBranchStackStoreRecordSchema.parse(input));
              await atomicWritePrivateTextFile(path, `${JSON.stringify(record, null, 2)}\n`);
            },
          }),
        { lockMaxWaitMs: 120_000 },
      );
    },
    operationWorktreePath(scope, operationId, branch) {
      const branchHash = createHash("sha256").update(branch).digest("hex").slice(0, 12);
      // Operation checkouts live in the writable `worktrees` storage subfolder, one write unit per
      // operation branch. The desktop's own Git runs under the private-state guard, which denies
      // writes elsewhere in the storage root (specs/command-sandbox.md); a checkout under
      // `git-branch-stacks/` failed with "Operation not permitted" before Git could create it.
      return join(
        dataRoot(),
        "worktrees",
        ".branch-stack-operations",
        `${scopeHash(scope)}-${operationId}-${branchHash}`,
      );
    },
  };
}
