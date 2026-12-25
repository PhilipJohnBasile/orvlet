export type MentionCategory =
  | "files"
  | "skills"
  | "commands"
  | "subagents"
  | "whiteboards"
  | "sessions"
  | "plugins"
  /** `@diff`, `@git:<ref>` and MCP resources (specs/composer-context-references.md). */
  | "context";

export interface MentionItemData {
  /** Accepted inline citation comment; the quote and source remain in the mention. */
  citationComment?: string;
  kind?: "file" | "directory" | "whiteboard";
  path?: string;
  relativePath?: string;
  startLine?: number;
  endLine?: number;
  /** File mention mode stored in the chip (specs/file-mention-modes.md); absent means path only. */
  fileMode?: "path" | "contents" | "summary";
  /** The local model's summary of the file, sent as text when the mode is summary (row 2781). */
  fileSummary?: string;
  boardId?: string;
  scope?: "built-in" | "workspace" | "user" | "plugin";
  source?: "built-in" | "user" | "plugin";
  model?: string;
  /** Plugin identity stability (`name@marketplace`), the canonical link target; label is not part of identity. */
  pluginId?: string;
  /** Plugin marketplace listing original symbols; for UI use only, must be loaded over HTTPS after the test. */
  icon?: string;
  /** Skill metadata file: brand colour (`#rrggbb`) for the picker (specs/skill-run-settings.md). */
  brandColor?: string;
  /** Skill metadata file: a prompt the skill suggests; shown in the picker. */
  defaultPrompt?: string;
  /** Row 3400: external MCP-served slash-menu skill provenance (`server:skill`). */
  origin?: "local" | "mcp";
  server?: string;
  /** `@model` per-message composer override payload (specs/composer-and-thread-ergonomics.md). */
  modelOverride?: {
    providerId: string;
    providerLabel: string;
    modelId: string;
    modelLabel: string;
  };
  /** `@side-chat` ask-first composer reference payload (specs/composer-and-thread-ergonomics.md). */
  sideChatReference?: {
    workspaceKey: string;
    parentSessionId: string;
    childSessionId: string;
    title: string;
    summary: string;
  };
  /** Paired user browser extension open tab mention (specs/browser-extension-page-share.md). */
  browserTab?: import("./userBrowserMentions.js").UserBrowserTabMention;
}

export interface MentionItem {
  id: string;
  category: MentionCategory;
  label: string;
  description: string;
  value: string;
  markdown: string;
  keywords?: string[];
  data?: MentionItemData;
  /**
   * Localized display names are only for panel rendering (such as Plugin listing displayName).
   * `label` is also the carrier label for the panel and chip/markdown; directly localizing `label` will make the
   * composer chip and message bubble (for markdown label repair) disconnected; the panel shows the list separately with this field.
   */
  displayLabel?: string;
  /** Selection disabled (V1 same-name Plugin conflict fail closed): panels can be seen but not selected. */
  disabled?: boolean;
  /** Dismissal reason, shown as a subtle information dot on the right side of the candidate line. */
  disabledReason?: string;
}

export interface MentionCategoryResult {
  items: MentionItem[];
  loading: boolean;
  error: Error | null;
  emptyText: string;
  title: string;
  refresh?: () => Promise<void>;
}
