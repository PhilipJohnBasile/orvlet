// The desktop activity ledger (specs/activity-ledger.md, row 2784): everything an agent did on this Mac, derived from the
// tool calls of finished turns into one searchable local list. Pure: this module reads tool parts and formats entries; the
// Local Host service stores them and signs exports. Values are bounded and secret-redacted; message bodies are never kept.
import { createHash } from "node:crypto";
import { redactSecretText } from "./secret-text-redaction.js";

export type ActivityKind = "file" | "page" | "app" | "message" | "command";

export interface ActivityUndo {
  /** "checkpoint": the task's checkpoint timeline can put the file back; "none": nothing Orvlet can undo. */
  kind: "checkpoint" | "none";
  note: string;
}

export interface ActivityEntry {
  id: string;
  at: number;
  taskId: string;
  workspaceKey: string;
  kind: ActivityKind;
  /** The tool that did it. */
  tool: string;
  /** What happened, one line: "Edited src/a.ts", "Opened example.com/docs", "Controlled Notes", "Drafted mail to a@b.c". */
  summary: string;
  /** The searchable subject: a path, a URL without query, an app name, a recipient and subject. */
  subject: string;
  undo: ActivityUndo;
}

interface ToolPart {
  type: string;
  tool?: string;
  callId?: string;
  state?: { status: string; input?: unknown; error?: string };
}

const FILE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit", "ApplyPatch", "apply_patch"]);
const MESSAGE_TOOL = /(?:^|__)(?:messages_send|mail_create_draft|mail_send|calendar_create_event|slack_[a-z_]*send[a-z_]*|post_message)$/u;
const APP_TOOL = /(?:^|__)(?:computer[-_]?use|computer)(?:__|_)|^mcp__computer-use__/u;
const URL_PATTERN = /https?:\/\/[^\s"'`)<>]+/gu;

const str = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** A URL without credentials, query or fragment: host and path only. */
export function ledgerUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return clip(`${url.host}${url.pathname === "/" ? "" : url.pathname}`, 200);
  } catch {
    return null;
  }
}

function entryId(taskId: string, callId: string, kind: string, subject: string): string {
  return createHash("sha256").update(`${taskId}\0${callId}\0${kind}\0${subject}`).digest("hex").slice(0, 16);
}

/** Entries for the completed tool calls of one finished turn. `callId` falls back to the part index. */
export function deriveActivityEntries(input: { taskId: string; workspaceKey: string; at: number; parts: readonly ToolPart[] }): ActivityEntry[] {
  const entries: ActivityEntry[] = [];
  input.parts.forEach((part, index) => {
    if (part.type !== "tool" || !part.tool || !part.state || part.state.status !== "completed") return;
    const tool = part.tool;
    const args = (part.state.input ?? {}) as Record<string, unknown>;
    const callId = part.callId ?? `part-${index}`;
    const push = (kind: ActivityKind, summary: string, subject: string, undo: ActivityUndo) =>
      entries.push({
        id: entryId(input.taskId, callId, kind, subject),
        at: input.at,
        taskId: input.taskId,
        workspaceKey: input.workspaceKey,
        kind,
        tool,
        summary: redactSecretText(clip(summary, 240)),
        subject: redactSecretText(clip(subject, 240)),
        undo,
      });
    if (FILE_TOOLS.has(tool)) {
      const paths = new Set<string>();
      const single = str(args.file_path) ?? str(args.notebook_path);
      if (single) paths.add(single);
      const patch = str(args.patch_text) ?? str(args.patch);
      for (const match of patch?.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gmu) ?? []) if (match[1]) paths.add(match[1].trim());
      for (const path of paths) {
        push("file", `${tool === "Write" ? "Wrote" : "Edited"} ${path}`, path, { kind: "checkpoint", note: "Restore this file from the task's checkpoints." });
      }
      return;
    }
    if (tool === "WebFetch") {
      const target = ledgerUrl(str(args.url) ?? "");
      if (target) push("page", `Fetched ${target}`, target, { kind: "none", note: "Reading a page changes nothing to undo." });
      return;
    }
    if (tool.endsWith("node_repl__js")) {
      const code = str(args.code) ?? str(args.text) ?? "";
      const seen = new Set<string>();
      for (const raw of code.match(URL_PATTERN) ?? []) {
        const target = ledgerUrl(raw);
        if (target && !seen.has(target)) {
          seen.add(target);
          push("page", `Visited ${target}`, target, { kind: "none", note: "Visiting a page changes nothing to undo." });
        }
      }
      return;
    }
    if (MESSAGE_TOOL.test(tool)) {
      const recipient = str(args.to) ?? str(args.recipient) ?? str(args.chat) ?? str(args.channel) ?? str(args.title) ?? "";
      const subject = str(args.subject) ?? "";
      const label = [recipient, subject].filter(Boolean).join(" — ") || tool;
      push("message", `${/send|post/u.test(tool) ? "Sent" : "Drafted"} ${label}`, label, {
        kind: "none",
        note: /send|post/u.test(tool) ? "A sent message cannot be recalled by Orvlet." : "Delete the draft in the app that holds it.",
      });
      return;
    }
    if (APP_TOOL.test(tool)) {
      const app = str(args.app) ?? str(args.application) ?? str(args.bundleId) ?? str(args.bundle_id);
      if (app) push("app", `Controlled ${app}`, app, { kind: "none", note: "Actions in another app are not recorded as changes Orvlet can undo." });
      return;
    }
    if (tool === "Bash" || tool === "bash") {
      const command = str(args.command);
      if (command) push("command", `Ran ${clip(command.replace(/\s+/gu, " "), 160)}`, command, { kind: "none", note: "A shell command has no generic undo." });
    }
  });
  return entries;
}

export interface LedgerQuery {
  text?: string;
  kind?: ActivityKind;
  taskId?: string;
  since?: number;
}

export function matchesLedgerQuery(entry: ActivityEntry, query: LedgerQuery): boolean {
  if (query.kind && entry.kind !== query.kind) return false;
  if (query.taskId && entry.taskId !== query.taskId) return false;
  if (query.since !== undefined && entry.at < query.since) return false;
  const text = query.text?.trim().toLowerCase();
  if (!text) return true;
  return text.split(/\s+/u).every((word) => `${entry.summary} ${entry.subject} ${entry.tool} ${entry.kind}`.toLowerCase().includes(word));
}

/** The exact bytes an export signs: stable key order, one entry per line. */
export function canonicalLedgerExport(entries: readonly ActivityEntry[], exportedAt: number): string {
  const lines = entries.map((entry) =>
    JSON.stringify([entry.id, entry.at, entry.taskId, entry.workspaceKey, entry.kind, entry.tool, entry.summary, entry.subject, entry.undo.kind]),
  );
  return `orvlet-activity-ledger v1\n${exportedAt}\n${entries.length}\n${lines.join("\n")}\n`;
}
