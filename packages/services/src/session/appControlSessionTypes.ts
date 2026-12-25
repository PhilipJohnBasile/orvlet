import type { OrvletWorkspaceRef } from "@orvlet/shared";

export interface ColdTaskMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt: number;
  artifactRefs?: string[];
  offset?: number;
  continued?: boolean;
}

export type ColdTaskMessagesResult =
  | { ok: true; sessionId: string; messages: ColdTaskMessage[]; nextCursor: string | null; hasMore: boolean; totalVisibleCount: number; coldRead: true }
  | { ok: false; code: "not_found" | "forbidden" | "stale_cursor" | "unavailable"; message: string };

export interface ReadTaskMessagesColdParams {
  dbPath: string;
  sessionId: string;
  workspace: Pick<OrvletWorkspaceRef, "workspacePath" | "workspaceIdentity">;
  cursor?: string;
  limit?: number;
}

export interface ColdPageScope {
  callerId: string;
  workspace: OrvletWorkspaceRef;
  signingKey: string;
}
