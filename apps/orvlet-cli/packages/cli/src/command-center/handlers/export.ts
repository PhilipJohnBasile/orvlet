// `/export [--format markdown|bundle] [path]` (specs/cli-task-commands.md): the open task as a
// redacted Markdown file or an importable task bundle. The transcript comes from
// `loadSessionTranscript`, which leaves out private `!!` rows; every file says so.
import { isAbsolute, resolve } from "node:path";
import {
  buildTaskBundle,
  serializeTaskBundle,
  toolStatusOf,
  type TaskBundle,
  type TaskBundleEntryDraft,
} from "@orvlet/shared/task-bundle";
import type { TuiSubmitPromptResult } from "@orvlet/tui";
import type { CommandCenterApp, CommandCenterDeps } from "../types.js";

const EXPORT_USAGE = "Usage: /export [--format markdown|bundle] [path]";
export const PRIVATE_ROWS_NOTICE = "Private shell commands (`!!`) and their output are not included.";
const SUBJECT_KEYS = ["command", "file_path", "path", "url", "pattern", "query", "description"] as const;

type Transcript = NonNullable<Awaited<ReturnType<NonNullable<CommandCenterApp["loadSessionTranscript"]>>>>;

function toolSubject(input: Record<string, unknown>): string {
  for (const key of SUBJECT_KEYS) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value.replace(/\s+/gu, " ").trim().slice(0, 400);
  }
  return "";
}

/** Transcript rows as bundle entries: user text, assistant text and one line per tool call. */
export function transcriptToBundleEntries(transcript: Transcript): TaskBundleEntryDraft[] {
  const entries: TaskBundleEntryDraft[] = [];
  for (const message of transcript) {
    if (message.role === "user") {
      if (message.content.trim()) entries.push({ kind: "user", text: message.content });
      continue;
    }
    if (message.role !== "agent") continue;
    if (!message.parts?.length) {
      if (message.content.trim()) entries.push({ kind: "assistant", text: message.content });
      continue;
    }
    for (const part of message.parts) {
      if (part.type === "text" && part.text.trim()) entries.push({ kind: "assistant", text: part.text });
      else if (part.type === "tool") {
        entries.push({ kind: "tool", name: part.toolName || "Tool", subject: toolSubject(part.input), status: toolStatusOf(part.status) });
      }
    }
  }
  return entries;
}

/** Inline code whose delimiter is longer than any backtick run inside it. */
function inlineCode(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/gu)].map((match) => match[0].length));
  const delimiter = "`".repeat(longest + 1);
  return longest > 0 ? `${delimiter} ${text} ${delimiter}` : `${delimiter}${text}${delimiter}`;
}

/** The Markdown file of a (redacted) bundle. */
export function bundleToMarkdown(bundle: TaskBundle, exportedAt: Date): string {
  const lines = [
    `# ${bundle.title}`,
    "",
    `Exported from Orvlet on ${exportedAt.toISOString().slice(0, 10)}. Secrets, tokens and home-folder paths are redacted. ${PRIVATE_ROWS_NOTICE}`,
  ];
  let previous: string | undefined;
  for (const entry of bundle.entries) {
    const heading = entry.kind === "user" ? "## User" : "## Assistant";
    if (heading !== previous) lines.push("", heading);
    previous = heading;
    if (entry.kind === "tool") {
      const subject = entry.subject ? ` ${inlineCode(entry.subject)}` : "";
      lines.push("", `> **Tool** ${entry.name}${subject} (${entry.status})`);
    } else if (entry.kind === "subagent") {
      lines.push("", `> **Subagent** ${entry.subagentType} (${entry.status})`, "", entry.text);
    } else {
      lines.push("", entry.text);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function exportFileName(title: string, date: Date, format: "markdown" | "bundle"): string {
  const slug =
    title
      .normalize("NFKD")
      .replace(/[^\w\s-]/gu, "")
      .trim()
      .replace(/\s+/gu, "-")
      .slice(0, 60)
      .replace(/-+$/gu, "") || "task";
  return `${slug}-${date.toISOString().slice(0, 10)}${format === "bundle" ? ".orvlet-task.json" : ".md"}`;
}

function parseExportArgs(args: string): { format: "markdown" | "bundle"; path?: string } | undefined {
  let rest = args.trim();
  let format: "markdown" | "bundle" = "markdown";
  const option = /^--format(?:\s+|=)(\S+)\s*/u.exec(rest);
  if (option) {
    const value = option[1]!.toLowerCase();
    if (value !== "markdown" && value !== "md" && value !== "bundle") return undefined;
    format = value === "bundle" ? "bundle" : "markdown";
    rest = rest.slice(option[0].length).trim();
  }
  if (rest.startsWith("-")) return undefined;
  return rest ? { format, path: rest.replace(/^["']|["']$/gu, "") } : { format };
}

export async function handleExportCommand(args: string, deps: CommandCenterDeps): Promise<TuiSubmitPromptResult> {
  const mode = deps.getMode?.();
  const parsed = parseExportArgs(args);
  if (!parsed) return { mode, response: EXPORT_USAGE, exitCode: 1 };
  if (!deps.writeExportFile || !deps.workspaceDirectory) {
    return { mode, response: "Exporting is not available in this client.", exitCode: 1 };
  }
  const app = await deps.getApp();
  const transcript = (await app.loadSessionTranscript?.()) ?? [];
  const entries = transcriptToBundleEntries(transcript);
  if (entries.length === 0) return { mode, response: "Nothing to export yet." };
  const exportedAt = deps.now?.() ?? new Date();
  const title = (await deps.currentTaskTitle?.()) || "Orvlet task";
  const bundle = buildTaskBundle({
    title,
    exportedAt,
    entries,
    workspaceRoot: deps.workspaceDirectory(),
    ...(app.getModel?.() ? { settings: { model: app.getModel?.() ?? "", mode: mode ?? "" } } : {}),
  });
  const content = parsed.format === "bundle" ? serializeTaskBundle(bundle) : bundleToMarkdown(bundle, exportedAt);
  const target = parsed.path ?? exportFileName(bundle.title, exportedAt, parsed.format);
  const path = isAbsolute(target) ? target : resolve(deps.workspaceDirectory(), target);
  await deps.writeExportFile(path, content);
  const messages = bundle.entries.filter((entry) => entry.kind === "user" || entry.kind === "assistant").length;
  const redacted = bundle.redaction.count;
  return {
    mode,
    response: [
      `Exported ${messages} message${messages === 1 ? "" : "s"} to ${path} (${parsed.format === "bundle" ? "task bundle" : "Markdown"}, ${redacted} value${redacted === 1 ? "" : "s"} redacted).`,
      PRIVATE_ROWS_NOTICE,
    ].join("\n"),
  };
}
