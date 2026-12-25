// Runtime-validated messages for live session sharing (specs/collab.md): the redacted projection the
// sharing window reports to Main, the guest prompts Main relays back to that window, the state the
// host's interface reads, and the guest API bodies. Main relays; it never owns task state.
import { z } from "zod";
import {
  REMOTE_CONTROL_MAX_ROWS,
  REMOTE_CONTROL_MAX_TITLE_CHARS,
  remoteConversationItemSchema,
  remoteTaskStatusSchema,
  type RemoteControlInterfaceOption,
} from "./remoteControl.js";

export const COLLAB_DEFAULT_PORT = 47_832;
export const COLLAB_MAX_COMMENT_CHARS = 2_000;
export const COLLAB_MAX_PROMPT_CHARS = 4_000;
export const COLLAB_MAX_NAME_CHARS = 40;
export const COLLAB_MAX_FEED = 200;
export const COLLAB_MAX_DURATION_MS = 8 * 60 * 60_000;
/** Guests connected to one sharing session at the same time (specs/collab-coediting-multi-guest-row1247.md). */
export const COLLAB_MAX_GUESTS = 4;
/** Shown next to the fingerprint (specs/collab-coediting.md, "The guest's browser and the certificate"). */
export const COLLAB_CERTIFICATE_NOTICE =
  "The guest's browser will warn that this certificate is not trusted and does not check it for them. " +
  "Before continuing, the guest should compare the certificate fingerprint in the browser's certificate details with this one.";

const idSchema = z.string().min(1).max(512);

/** What the guest sees of the shared task. No interaction ids, options, tool output or reasoning. */
export const collabTaskViewSchema = z
  .object({
    title: z.string().max(REMOTE_CONTROL_MAX_TITLE_CHARS),
    status: remoteTaskStatusSchema,
    items: z.array(remoteConversationItemSchema).max(REMOTE_CONTROL_MAX_ROWS),
    olderItemsOmitted: z.boolean(),
    /** An approval or question is waiting for the host; nothing else about it is shared. */
    waitingForHost: z.boolean(),
    /** The task is settled and takes a follow-up now. */
    acceptsPrompt: z.boolean(),
  })
  .strict();
export type CollabTaskView = z.infer<typeof collabTaskViewSchema>;

/** Renderer → Main: the latest redacted projection of the shared task, or null when unreadable. */
export const collabTaskReportSchema = z
  .object({ sessionId: idSchema, view: collabTaskViewSchema.nullable() })
  .strict();
export type CollabTaskReport = z.infer<typeof collabTaskReportSchema>;

export const collabFeedKindSchema = z.enum(["comment", "suggestion", "prompt"]);
export type CollabFeedKind = z.infer<typeof collabFeedKindSchema>;

// ── Group conversations (specs/collab-group-conversation-row1477.md) ──

/** What one guest may do: read only, also post to the people thread, or also ask the AI. */
export const collabGuestRoleSchema = z.enum(["viewer", "commenter", "contributor"]);
export type CollabGuestRole = z.infer<typeof collabGuestRoleSchema>;
/** A new guest's role: the single-guest behavior before roles (comment and suggest, no prompts). */
export const COLLAB_DEFAULT_GUEST_ROLE: CollabGuestRole = "commenter";
/** The mention id of the host and of the AI participant; guests are mentioned by their guest id. */
export const COLLAB_MENTION_HOST = "host";
export const COLLAB_MENTION_AI = "ai";
/** The host's name in the people thread. */
export const COLLAB_HOST_NAME = "Host";
export const COLLAB_MAX_ATTACHMENT_CHARS = 32_000;
export const COLLAB_MAX_ATTACHMENT_NAME_CHARS = 120;
/** Attachments whose content a sharing session keeps (the oldest content drops first). */
export const COLLAB_MAX_ATTACHMENTS = 20;
/** Body limit of `POST comment`, which may carry an attachment. */
export const COLLAB_MAX_COMMENT_BODY_BYTES = 48 * 1024;
export const COLLAB_ATTACHMENT_MEDIA_TYPES = ["text/plain", "text/markdown", "text/csv", "application/json"] as const;
/**
 * Tools that read the host's private records (project memory, other conversations, browser and
 * screen memory). Every turn a guest starts is sent with them disallowed.
 */
export const COLLAB_GUEST_TURN_DISALLOWED_TOOLS = [
  "MemoryRecall",
  "MemoryReflect",
  "MemoryRetain",
  "MemoryEdit",
  "SearchSessions",
  "BrowserMemorySearch",
  "ChronicleSearch",
] as const;

const AI_MENTION_NAMES = ["ai", "orvlet"];

/** True when the character after a mention ends the name (end of text, space or punctuation). */
function endsName(text: string, index: number): boolean {
  const next = text[index];
  return next === undefined || !/[\p{L}\p{N}_]/u.test(next);
}

/**
 * The ids a message mentions (row 1477, "The people thread and mentions"): `@AI`/`@Orvlet` → "ai",
 * `@host` → "host", `@Name` → that participant's id. Names compare without regard to case, the
 * longest name wins and must end at a word boundary. Each id appears once, in first-mention order.
 * Pure.
 */
export function parseCollabMentions(text: string, participants: ReadonlyArray<{ id: string; name: string }>): string[] {
  const candidates = [
    ...AI_MENTION_NAMES.map((name) => ({ id: COLLAB_MENTION_AI, name })),
    { id: COLLAB_MENTION_HOST, name: "host" },
    ...participants.filter((participant) => participant.name.trim()).map((participant) => ({ id: participant.id, name: participant.name })),
  ].sort((left, right) => right.name.length - left.name.length);
  const lower = text.toLowerCase();
  const found: string[] = [];
  for (let index = lower.indexOf("@"); index >= 0; index = lower.indexOf("@", index + 1)) {
    // An "@" inside a word (an email address) is not a mention.
    if (index > 0 && /[\p{L}\p{N}_.]/u.test(lower[index - 1] ?? "")) continue;
    const rest = lower.slice(index + 1);
    const match = candidates.find(
      (candidate) => rest.startsWith(candidate.name.toLowerCase()) && endsName(rest, candidate.name.length),
    );
    if (match && !found.includes(match.id)) found.push(match.id);
  }
  return found;
}

export const collabAttachmentSchema = z
  .object({
    name: z.string().trim().min(1).max(COLLAB_MAX_ATTACHMENT_NAME_CHARS),
    mediaType: z.enum(COLLAB_ATTACHMENT_MEDIA_TYPES),
    text: z.string().min(1).max(COLLAB_MAX_ATTACHMENT_CHARS),
  })
  .strict();
export type CollabAttachment = z.infer<typeof collabAttachmentSchema>;

/** What a view carries of an attachment; the content is read by id. */
export interface CollabAttachmentMeta {
  id: string;
  name: string;
  mediaType: CollabAttachment["mediaType"];
  chars: number;
  /** The content was dropped to keep the session's attachment limit. */
  available: boolean;
}

export interface CollabFeedEntry {
  id: number;
  kind: CollabFeedKind;
  guest: string;
  text: string;
  at: number;
  /** The authenticated guest id of the author, or `"host"`; absent on entries before roles. */
  authorId?: string;
  /** Who the message mentions: `"host"`, `"ai"` or guest ids (parsed by Main when it arrived). */
  mentions?: string[];
  attachment?: CollabAttachmentMeta;
}

/** Settings of a new sharing session (host → Main). */
export const collabStartRequestSchema = z
  .object({
    taskId: idSchema,
    title: z.string().max(REMOTE_CONTROL_MAX_TITLE_CHARS),
    address: z.string().trim().min(1).max(64),
    port: z.number().int().min(1024).max(65_535),
  })
  .strict();
export type CollabStartRequest = z.infer<typeof collabStartRequestSchema>;

/** One connected guest as the host's interface shows it. */
export interface CollabGuestSummary {
  /** The authenticated device id of the guest's token. */
  id: string;
  name: string;
  joinedAt: number;
  /** The host let this guest send prompts (per guest; a new guest starts without). Same as role "contributor". */
  allowPrompts: boolean;
  role: CollabGuestRole;
}

export interface CollabSessionView {
  sessionId: string;
  taskId: string;
  title: string;
  /** https://address:port/ */
  url: string;
  fingerprint: string;
  startedAt: number;
  endsAt: number;
  /** The current single-use invitation, while one is open and the session is not full. */
  pairing: { code: string; expiresAt: number } | null;
  /** Connected guests in the order they joined (at most `COLLAB_MAX_GUESTS`). */
  guests: CollabGuestSummary[];
  /** The earliest connected guest, or null; kept for single-guest callers. */
  guest: { name: string; joinedAt: number } | null;
  feed: CollabFeedEntry[];
  /** True in the window that started sharing (it holds the lease and sends guest prompts). */
  ownedHere: boolean;
  /** The file open for co-editing, or null (specs/collab-coediting.md). */
  doc: { docId: string; name: string } | null;
  /** Why the last co-edited document closed, while none is open. */
  docEnded: string | null;
  /** `<url>#fp=<fingerprint>&code=<code>` while a code is open, for pinned peers. */
  invitation: string | null;
}

/** Main → renderer: everything the host's interface shows. */
export interface CollabState {
  interfaces: RemoteControlInterfaceOption[];
  session: CollabSessionView | null;
  starting: boolean;
  error: string | null;
  /** Why the last session ended, for the dialog. */
  endedReason: string | null;
}

/** Main → sharing window: a prompt the guest asked to send. */
export const collabGuestPromptSchema = z
  .object({
    actionId: z.string().min(1).max(128),
    sessionId: idSchema,
    taskId: idSchema,
    text: z.string().min(1).max(COLLAB_MAX_PROMPT_CHARS),
    /** The authenticated guest who sent it; the sharing window re-checks this guest's grant. */
    guestId: z.string().min(1).max(128),
    guest: z.string().max(COLLAB_MAX_NAME_CHARS),
    /** A text file a contributor attached to an `@AI` message (row 1477). */
    attachment: collabAttachmentSchema.optional(),
  })
  .strict();
export type CollabGuestPrompt = z.infer<typeof collabGuestPromptSchema>;

export const collabPromptOutcomeSchema = z.enum(["done", "refused", "stale", "failed"]);
export type CollabPromptOutcome = z.infer<typeof collabPromptOutcomeSchema>;

/** Sharing window → Main: what a guest prompt did. */
export const collabGuestPromptResultSchema = z
  .object({
    actionId: z.string().min(1).max(128),
    outcome: collabPromptOutcomeSchema,
    message: z.string().max(300).optional(),
  })
  .strict();
export type CollabGuestPromptResult = z.infer<typeof collabGuestPromptResultSchema>;

/** Host → Main: grant or withdraw prompts for one connected guest. */
export const collabGuestPermissionRequestSchema = z
  .object({ guestId: z.string().min(1).max(128), allow: z.boolean() })
  .strict();

/** Host → Main: set one connected guest's role (row 1477). */
export const collabGuestRoleRequestSchema = z
  .object({ guestId: z.string().min(1).max(128), role: collabGuestRoleSchema })
  .strict();

/** Host → Main: a message from the host to the people thread (row 1477). */
export const collabHostMessageSchema = z
  .object({ text: z.string().trim().min(1).max(COLLAB_MAX_COMMENT_CHARS) })
  .strict();

/** Host → Main: remove one connected guest. */
export const collabGuestRemoveRequestSchema = z.object({ guestId: z.string().min(1).max(128) }).strict();

// ── Guest API bodies (strict: an unexpected field is refused) ──

export const collabJoinBodySchema = z
  .object({ code: z.string().min(1).max(32), name: z.string().max(200).optional() })
  .strict();

export const collabCommentBodySchema = z
  .object({
    text: z.string().trim().min(1).max(COLLAB_MAX_COMMENT_CHARS),
    attachment: collabAttachmentSchema.optional(),
  })
  .strict();

export const collabPromptBodySchema = z
  .object({ text: z.string().trim().min(1).max(COLLAB_MAX_PROMPT_CHARS) })
  .strict();

/** A feed entry as a joining peer receives it from another host (validated, row 1477). */
export const collabFeedEntrySchema = z
  .object({
    id: z.number().int().nonnegative(),
    kind: collabFeedKindSchema,
    guest: z.string().max(COLLAB_MAX_NAME_CHARS + 8),
    text: z.string().max(COLLAB_MAX_PROMPT_CHARS),
    at: z.number(),
    authorId: z.string().max(128).optional(),
    mentions: z.array(z.string().max(128)).max(32).optional(),
    attachment: z
      .object({
        id: z.string().max(64),
        name: z.string().max(COLLAB_MAX_ATTACHMENT_NAME_CHARS),
        mediaType: z.enum(COLLAB_ATTACHMENT_MEDIA_TYPES),
        chars: z.number().int().nonnegative(),
        available: z.boolean(),
      })
      .optional(),
  })
  .strip();

// ── Joining another Mac's shared conversation (row 1477, "Invitation with a pinned fingerprint") ──

/** What the joining guest's view carries (the guest API's `GET view`). */
export interface CollabPeerView {
  task: CollabTaskView | null;
  feed: CollabFeedEntry[];
  canPrompt: boolean;
  role: CollabGuestRole;
  /** Everyone connected, for @mentions. */
  participants: Array<{ id: string; name: string; role: CollabGuestRole }>;
  /** This guest's own id, to mark entries that mention it. */
  you: string;
}

/** Main → renderer: the state of this Orvlet's own join of another host's conversation. */
export interface CollabPeerState {
  status: "idle" | "joining" | "joined" | "ended";
  /** `address:port` of the host, once an invitation was accepted. */
  host: string | null;
  guest: { id: string; name: string } | null;
  view: CollabPeerView | null;
  /** Why joining failed, or why the session ended. */
  error: string | null;
}

export const collabPeerJoinRequestSchema = z
  .object({ invitation: z.string().trim().min(1).max(512), name: z.string().max(COLLAB_MAX_NAME_CHARS).optional() })
  .strict();
export type CollabPeerJoinRequest = z.infer<typeof collabPeerJoinRequestSchema>;

export const collabPeerPostRequestSchema = z
  .object({
    text: z.string().trim().min(1).max(COLLAB_MAX_COMMENT_CHARS),
    attachment: collabAttachmentSchema.optional(),
  })
  .strict();
export type CollabPeerPostRequest = z.infer<typeof collabPeerPostRequestSchema>;

export interface CollabPeerPostResult {
  ok: boolean;
  /** Set when the message mentioned the AI: what the host's Mac did with it. */
  ai?: { outcome: CollabPromptOutcome; message?: string };
  error?: string;
}
