// Settings → Memory review (specs/memory-review-corrections.md, "Protocol"): the management agent
// runs the CLI file memory store on one project's memory folder under its own storage root. The
// params are validated at runtime; a store refusal answers with its English message.
import { createNodeFileSystemAdapter } from "@orvlet/adapters/fs";
import { markMemorySourcesDeleted, reviewProjectMemoryFolder, reviseProjectMemoryFolder, type MemoryRevisionAction } from "@orvlet/core";
import {
  orvletMemoryReviewMethods,
  orvletMemoryReviewParamsSchema,
  orvletMemoryReviewResultSchema,
  orvletMemoryReviseParamsSchema,
  orvletMemoryReviseResultSchema,
  orvletMemorySourcesDeletedParamsSchema,
  orvletMemorySourcesDeletedResultSchema,
  type OrvletMemorySourcesDeletedResult,
  type OrvletMemoryReviewResult,
  type OrvletMemoryReviseResult,
  type OrvletMemoryRevision,
  type OrvletProtocolRequest,
} from "@orvlet/shared";
import type { FileSystemPort } from "@orvlet/contracts";
import { parseParams, ProtocolRequestError } from "./server-types.js";
import { resolveTemporarySessionStorageRoot } from "./temporary-sessions.js";
import type { ProtocolDispatchOwner } from "./server-operation-contracts.js";

/** Store refusals (a missing memory, an exclusion, a bad folder) keep their message for Settings. */
const MEMORY_REVIEW_REFUSED = -32_010;

export interface MemoryReviewDependencies {
  cliStorageRoot: string;
  fileSystem: FileSystemPort;
}

function toAction(revision: OrvletMemoryRevision): MemoryRevisionAction {
  switch (revision.action) {
    case "edit":
      return {
        action: "edit",
        name: revision.name,
        ...(revision.description !== undefined ? { description: revision.description } : {}),
        ...(revision.body !== undefined ? { body: revision.body } : {}),
      };
    case "delete":
      return { action: "delete", names: revision.names };
    case "exclude":
      return { action: "exclude", exclusion: revision.exclusion };
    case "removeExclusion":
      return { action: "removeExclusion", exclusionId: revision.exclusionId };
    case "restore":
      return { action: "restore", name: revision.name };
    case "retainReviewFeedback":
      return { action: "retainReviewFeedback", bindings: revision.bindings };
    case "setIncludeSensitive":
      return { action: "setIncludeSensitive", enabled: revision.enabled };
    case "reviewSensitive":
      return { action: "reviewSensitive", ids: revision.ids === "all" ? "all" : [...revision.ids] };
    case "importMemories":
      return { action: "importMemories", entries: revision.entries.map((entry) => ({ ...entry })) };
  }
}

async function refusing<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Error && (error.name === "MemoryStoreError" || error.name === "MemoryStateUnreadableError")) {
      throw new ProtocolRequestError(MEMORY_REVIEW_REFUSED, error.message);
    }
    throw error;
  }
}

export async function reviewProjectMemoryOp(deps: MemoryReviewDependencies, rawParams: unknown): Promise<OrvletMemoryReviewResult> {
  const params = parseParams(orvletMemoryReviewParamsSchema, rawParams);
  const review = await refusing(() =>
    reviewProjectMemoryFolder({ fileSystem: deps.fileSystem, cliStorageRoot: deps.cliStorageRoot, folderId: params.folderId }),
  );
  return orvletMemoryReviewResultSchema.parse({ folderId: params.folderId, ...review });
}

export async function reviseProjectMemoryOp(deps: MemoryReviewDependencies, rawParams: unknown): Promise<OrvletMemoryReviseResult> {
  const params = parseParams(orvletMemoryReviseParamsSchema, rawParams);
  const result = await refusing(() =>
    reviseProjectMemoryFolder({
      fileSystem: deps.fileSystem,
      cliStorageRoot: deps.cliStorageRoot,
      folderId: params.folderId,
      revision: toAction(params.revision),
    }),
  );
  return orvletMemoryReviseResultSchema.parse(result);
}

/** The Host deleted tasks of a workspace: memories derived only from them are hidden for review. */
export async function memorySourcesDeletedOp(deps: MemoryReviewDependencies, rawParams: unknown): Promise<OrvletMemorySourcesDeletedResult> {
  const params = parseParams(orvletMemorySourcesDeletedParamsSchema, rawParams);
  const result = await refusing(() =>
    markMemorySourcesDeleted({
      fileSystem: deps.fileSystem,
      cliStorageRoot: deps.cliStorageRoot,
      workspacePath: params.workspacePath,
      ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
      taskIds: params.taskIds,
    }),
  );
  return orvletMemorySourcesDeletedResultSchema.parse(result);
}

export async function dispatchMemoryReviewProtocolRequest(owner: ProtocolDispatchOwner, request: OrvletProtocolRequest) {
  const deps: MemoryReviewDependencies = {
    cliStorageRoot: resolveTemporarySessionStorageRoot(owner.context.deps.env),
    fileSystem: createNodeFileSystemAdapter(),
  };
  switch (request.method) {
    case orvletMemoryReviewMethods.review:
      return await reviewProjectMemoryOp(deps, request.params);
    case orvletMemoryReviewMethods.revise:
      return await reviseProjectMemoryOp(deps, request.params);
    case orvletMemoryReviewMethods.sourcesDeleted:
      return await memorySourcesDeletedOp(deps, request.params);
    default:
      throw new ProtocolRequestError(-32601, `Method not found: ${request.method}`);
  }
}
