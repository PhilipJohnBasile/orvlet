// Code map on the Local Host (specs/code-map.md).
import type { Event } from "@orvlet/rpc";
import {
  ServiceChannels,
  type CodeMapChange,
  type CodeMapFreshness,
  type CodeMapNextEditRequest,
  type CodeMapNextEditResult,
  type CodeMapQuery,
  type CodeMapQueryResult,
  type CodeMapStatusView,
  type CodeMapWorkspaceRef,
} from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface ICodeMapService {
  /** The project's code map status; never builds and never reads project files. */
  status(request: { workspace: CodeMapWorkspaceRef }): Promise<CodeMapStatusView>;
  /** Starts an incremental build (or marks the running one to run again). */
  build(request: { workspace: CodeMapWorkspaceRef }): Promise<CodeMapStatusView>;
  /** Stat-only comparison of the project files with the built index. */
  checkFreshness(request: { workspace: CodeMapWorkspaceRef }): Promise<CodeMapFreshness>;
  /** Refreshes the index and embeds changed chunks with the Settings → Knowledge provider. */
  buildEmbeddings(request: { workspace: CodeMapWorkspaceRef }): Promise<CodeMapStatusView>;
  /** Removes the project's code map; project files are never touched. */
  deleteIndex(request: { workspace: CodeMapWorkspaceRef }): Promise<void>;
  /** The same answers the agent's CodeMap tool gets, from the built index (no refresh). */
  query(request: { workspace: CodeMapWorkspaceRef; query: CodeMapQuery }): Promise<CodeMapQueryResult>;
  /**
   * Where else a saved change is probably needed: other files' uses of the definitions it changed,
   * from the built index (specs/next-edit-suggestions.md). Never builds or refreshes the index.
   */
  nextEditLocations(request: CodeMapNextEditRequest): Promise<CodeMapNextEditResult>;
  readonly onDidChange: Event<CodeMapChange>;
}

export const ICodeMapService = createServiceDescriptor<ICodeMapService>(ServiceChannels.CodeMap);
