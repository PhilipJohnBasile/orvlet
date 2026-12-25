// Meaning search and a local summary over background sessions (specs/background-sessions-manager.md,
// row 2776). The Host owns the transcript reads and the on-device encoder; the renderer holds only
// the result list.
import type { Event } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface BackgroundSessionRef {
  /** The child session id (an agent's `sess_*`). */
  sessionId: string;
  title?: string;
}

export interface BackgroundSessionSearchRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  query: string;
  sessions: BackgroundSessionRef[];
  limit?: number;
}

export interface BackgroundSessionSearchMatch {
  sessionId: string;
  score: number;
  snippet: string;
}

export interface BackgroundSessionSearchResult {
  available: boolean;
  /** `notConfigured` or `notLocal` when the chosen encoder cannot run on this Mac. */
  reason?: "notConfigured" | "notLocal" | "failed" | "noSessions";
  errorMessage?: string;
  identity?: string;
  matches: BackgroundSessionSearchMatch[];
}

export interface BackgroundSessionSummaryResult {
  summary: string;
  /** The number of transcript messages the summary was built from. */
  messages: number;
}

/**
 * The Background tasks pane asks this Host service to rank its agent rows by meaning and to
 * summarise one idle row for the peek panel. No transcript leaves the Host.
 */
export interface IBackgroundSessionSearchService {
  search(request: BackgroundSessionSearchRequest): Promise<BackgroundSessionSearchResult>;
  summarize(request: {
    workspacePath: string;
    workspaceIdentity?: string;
    sessionId: string;
  }): Promise<BackgroundSessionSummaryResult>;
  readonly onDidChange?: Event<void>;
}

export const IBackgroundSessionSearchService = createServiceDescriptor<IBackgroundSessionSearchService>(
  ServiceChannels.BackgroundSessionSearch,
);
