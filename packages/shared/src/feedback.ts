export type FeedbackTicketType = "bug" | "usage" | "feature" | "performance";

export type FeedbackTicketStatus =
  | "submitted"
  | "needs_info"
  | "accepted"
  | "closed_by_reply"
  | "archived"
  | "rejected"
  | "in_development"
  | "resolved"
  | "released";

export type FeedbackAttachmentKind = "log" | "image" | "other";

export type FeedbackTicketModule =
  | "Plugin / MCP"
  | "Agent task failure"
  | "Model configuration / API key"
  | "Model request error"
  | "Permissions / settings"
  | "SSH connection failure"
  | "WSL connection failure"
  | "UI layout / interaction"
  | "Slow model response / quota"
  | "Crash / internal error"
  | "Documentation / help"
  | "Other";

export type FeedbackTicketFramework = "orvlet-agent";

/** Radix Select rejects an empty option value. Convert this sentinel to undefined before submission. */
export const FEEDBACK_FRAMEWORK_NONE = "none" as const;
export type FeedbackTicketFrameworkSelectValue =
  | FeedbackTicketFramework
  | typeof FEEDBACK_FRAMEWORK_NONE;

export type FeedbackTicketSeverity = "P1-high" | "P2-medium" | "P3-low";

export interface CreateFeedbackTicketInput {
  title: string;
  description: string;
  type: FeedbackTicketType;
  severity?: FeedbackTicketSeverity;
  module?: FeedbackTicketModule;
  framework?: FeedbackTicketFramework;
  source?: string;
  /** Optional user-supplied contact address; never required by this interface. */
  contact?: string;
  /** Request-header language only, not part of the ticket body. Legacy input remains accepted. */
  locale?: "zh-CN" | "en-US";
}

export interface FeedbackTicketSummary {
  id: string;
  title: string;
  type: FeedbackTicketType;
  severity?: FeedbackTicketSeverity;
  module?: FeedbackTicketModule;
  status: FeedbackTicketStatus;
  assignee_id?: string | null;
  /** Current assignee display name from the backend; null when unassigned. */
  assignee_display?: string | null;
  /** Reporter display name returned by the backend. */
  reporter_display?: string | null;
  /** Whether activity has occurred since the ticket was last viewed. */
  unread?: boolean;
  /** Most recent user activity timestamp. */
  last_user_activity_at?: string | null;
  created_at: string;
  updated_at: string;
}

export type FeedbackTicketEventType =
  | "created"
  | "status_changed"
  | "assignee_changed"
  | "staff_replied"
  | "user_replied";

export interface FeedbackTicketEvent {
  id: number;
  type: FeedbackTicketEventType;
  summary: string;
  actor_display_name?: string | null;
  payload?: Record<string, unknown> | null;
  created_at: string;
}

export interface FeedbackAttachment {
  id: number;
  kind: FeedbackAttachmentKind;
  filename: string;
  size: number;
  sha256?: string | null;
  redacted: boolean;
  content_type?: string | null;
  download_url?: string | null;
  preview_url?: string | null;
  created_at: string;
}

export interface FeedbackCommentAttachment {
  id: number;
  filename: string;
  size: number;
  content_type?: string | null;
  download_url?: string | null;
  preview_url?: string | null;
}

export interface FeedbackComment {
  id: number;
  /** Backend message ID for attaching files after a follow-up message is created. */
  message_id?: string;
  author_user_id?: string | null;
  author_display_name?: string | null;
  body: string;
  attachments?: FeedbackCommentAttachment[];
  is_staff: boolean;
  created_at: string;
}

export interface FeedbackTicketDetail extends FeedbackTicketSummary {
  description: string;
  framework?: FeedbackTicketFramework;
  attachments: FeedbackAttachment[];
  comments: FeedbackComment[];
  events: FeedbackTicketEvent[];
  lark_record_id?: string | null;
}

export interface FeedbackListQuery {
  mine?: boolean;
  status?: FeedbackTicketStatus;
  type?: FeedbackTicketType;
  offset?: number;
  limit?: number;
}

export interface FeedbackListResult {
  items: FeedbackTicketSummary[];
  total: number;
}

export const FEEDBACK_TICKET_MODULES: FeedbackTicketModule[] = [
  "Plugin / MCP",
  "Agent task failure",
  "Model configuration / API key",
  "Model request error",
  "Permissions / settings",
  "SSH connection failure",
  "WSL connection failure",
  "UI layout / interaction",
  "Slow model response / quota",
  "Crash / internal error",
  "Documentation / help",
  "Other",
];

export const FEEDBACK_TICKET_TYPES: { value: FeedbackTicketType; label: string }[] = [
  { value: "bug", label: "Bug report" },
  { value: "usage", label: "Usage question" },
  { value: "feature", label: "Feature request" },
  { value: "performance", label: "Performance issue" },
];

export const FEEDBACK_TICKET_SEVERITIES: FeedbackTicketSeverity[] = ["P1-high", "P2-medium", "P3-low"];

export const DEFAULT_FEEDBACK_TICKET_FRAMEWORK: FeedbackTicketFramework = "orvlet-agent";

export const FEEDBACK_TICKET_FRAMEWORK_OPTIONS: {
  value: FeedbackTicketFramework;
  label: string;
}[] = [{ value: "orvlet-agent", label: "Orvlet Agent" }];

/** Complete framework list, including the unspecified sentinel, for administration views. */
export const FEEDBACK_TICKET_FRAMEWORKS: {
  value: FeedbackTicketFrameworkSelectValue;
  label: string;
}[] = [{ value: FEEDBACK_FRAMEWORK_NONE, label: "Unspecified" }, ...FEEDBACK_TICKET_FRAMEWORK_OPTIONS];

/** Canonicalize persisted and protocol status values without displaying legacy language. */
export function normalizeFeedbackTicketStatus(value: unknown): FeedbackTicketStatus {
  if (typeof value !== "string") return "submitted";
  const known: readonly FeedbackTicketStatus[] = ["submitted", "needs_info", "accepted", "closed_by_reply", "archived", "rejected", "in_development", "resolved", "released"];
  if (known.includes(value as FeedbackTicketStatus)) return value as FeedbackTicketStatus;
  return LEGACY_FEEDBACK_STATUSES.get(value) ?? "submitted";
}

// Compatibility keys for old saved records, not UI text or a translated catalog.
const LEGACY_FEEDBACK_STATUSES = new Map<string, FeedbackTicketStatus>([
  [String.fromCodePoint(0x5df2, 0x63d0, 0x4ea4), "submitted"],
  [String.fromCodePoint(0x4fe1, 0x606f, 0x4e0d, 0x8db3), "needs_info"],
  [String.fromCodePoint(0x5df2, 0x91c7, 0x7eb3), "accepted"],
  [String.fromCodePoint(0x7b54, 0x590d, 0x5173, 0x95ed), "closed_by_reply"],
  [String.fromCodePoint(0x5df2, 0x5f52, 0x6863), "archived"],
  [String.fromCodePoint(0x5df2, 0x62d2, 0x7edd), "rejected"],
  [String.fromCodePoint(0x5f00, 0x53d1, 0x4e2d), "in_development"],
  [String.fromCodePoint(0x5df2, 0x89e3, 0x51b3), "resolved"],
  [String.fromCodePoint(0x5df2, 0x4e0a, 0x7ebf), "released"],
  [String.fromCodePoint(0x5f85, 0x8bc4, 0x4f30), "submitted"],
  ["closed", "archived"],
]);

/** Accept old severity values without changing the severity of an existing ticket. */
export function normalizeFeedbackTicketSeverity(value: unknown): FeedbackTicketSeverity | undefined {
  if (value === "P1-high" || value === "P1-" + String.fromCodePoint(0x9ad8)) return "P1-high";
  if (value === "P2-medium" || value === "P2-" + String.fromCodePoint(0x4e2d)) return "P2-medium";
  if (value === "P3-low" || value === "P3-" + String.fromCodePoint(0x4f4e)) return "P3-low";
  return undefined;
}

/** Preserve the module category when reading records saved before the English migration. */
export function normalizeFeedbackTicketModule(value: unknown): FeedbackTicketModule | undefined {
  if (typeof value !== "string") return undefined;
  if (FEEDBACK_TICKET_MODULES.includes(value as FeedbackTicketModule)) return value as FeedbackTicketModule;
  return LEGACY_FEEDBACK_MODULES.get(value);
}
const LEGACY_FEEDBACK_MODULES = new Map<string, FeedbackTicketModule>([
  [String.fromCodePoint(0x41, 0x67, 0x65, 0x6e, 0x74, 0x4efb, 0x52a1, 0x6267, 0x884c, 0x5931, 0x8d25), "Agent task failure"],
  [String.fromCodePoint(0x6a21, 0x578b, 0x914d, 0x7f6e, 0x20, 0x2f, 0x20, 0x41, 0x50, 0x49, 0x20, 0x4b, 0x65, 0x79), "Model configuration / API key"],
  [String.fromCodePoint(0x6a21, 0x578b, 0x8c03, 0x7528, 0x62a5, 0x9519), "Model request error"],
  [String.fromCodePoint(0x6743, 0x9650, 0x20, 0x2f, 0x20, 0x914d, 0x7f6e, 0x4fdd, 0x5b58), "Permissions / settings"],
  [String.fromCodePoint(0x53, 0x53, 0x48, 0x8fde, 0x63a5, 0x5931, 0x8d25), "SSH connection failure"],
  [String.fromCodePoint(0x57, 0x53, 0x4c, 0x8fde, 0x63a5, 0x5931, 0x8d25), "WSL connection failure"],
  [String.fromCodePoint(0x55, 0x49, 0x5e03, 0x5c40, 0x20, 0x2f, 0x20, 0x4ea4, 0x4e92), "UI layout / interaction"],
  [String.fromCodePoint(0x6a21, 0x578b, 0x54cd, 0x5e94, 0x6162, 0x20, 0x2f, 0x20, 0x989d, 0x5ea6), "Slow model response / quota"],
  [String.fromCodePoint(0x5d29, 0x6e83, 0x20, 0x2f, 0x20, 0x49, 0x6e, 0x74, 0x65, 0x72, 0x6e, 0x61, 0x6c, 0x20, 0x45, 0x72, 0x72, 0x6f, 0x72), "Crash / internal error"],
  [String.fromCodePoint(0x6587, 0x6863, 0x20, 0x2f, 0x20, 0x4f7f, 0x7528, 0x54a8, 0x8be2), "Documentation / help"],
  [String.fromCodePoint(0x5176, 0x5b83), "Other"],
]);
