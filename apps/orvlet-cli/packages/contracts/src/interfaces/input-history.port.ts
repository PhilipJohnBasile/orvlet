import type { InputHistoryId, ProjectId, SessionId } from "./shared.js";

export type InputHistoryKind = "prompt" | "steered_input" | "slash_command";

export interface InputHistoryAttachment {
  type: "file" | "image" | "pdf" | "url";
  path?: string;
  content?: string;
}

export interface InputHistoryEntry {
  id: InputHistoryId;
  projectID: ProjectId;
  sessionID?: SessionId;
  text: string;
  attachments?: InputHistoryAttachment[];
  kind: InputHistoryKind;
  time: {
    created: number;
  };
}

export interface RecordInputHistoryInput {
  projectID: ProjectId;
  sessionID?: SessionId;
  text: string;
  attachments?: InputHistoryAttachment[];
  kind: InputHistoryKind;
  /**
   * `history.maxBytes` (row 1935): after the entry is stored, the oldest prompts are trimmed until the
   * stored prompt text and attachment references fit. 0 or absent means no byte cap. The newest
   * entry is always kept.
   */
  maxBytes?: number;
  time?: {
    created?: number;
  };
}

export interface RecallPreviousInputHistoryInput {
  projectID: ProjectId;
  skip?: number;
}

export interface SearchInputHistoryInput {
  /** The current workspace's project: its entries come first. */
  projectID: ProjectId;
  /** Case-insensitive substring; empty matches every entry. */
  query: string;
  limit: number;
}

export interface InputHistoryStorePort {
  recordInputHistory(input: RecordInputHistoryInput): Promise<InputHistoryEntry | null>;
  recallPreviousInputHistory(
    input: RecallPreviousInputHistoryInput,
  ): Promise<InputHistoryEntry | null>;
  /**
   * Read-only prompt-history search (specs/tui-v508-terminal-additions.md): the current project's
   * matches newest first, then other projects' newest first. Optional for older stores.
   */
  searchInputHistory?(input: SearchInputHistoryInput): Promise<InputHistoryEntry[]>;
}
