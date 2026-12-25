/**
 * Conversation export (specs/conversation-export.md): turns conversation rows into Markdown, JSON or
 * a self-contained HTML page. Pure: no IO. Every piece of text passes the shared secret redaction
 * (`redactSecretText` in `@orvlet/shared`), so exported files and the clipboard never carry
 * credentials or the user's home path. Sharing is local-only: nothing here uploads anything.
 */
import { SECRET_REDACTION_MARKER, redactSecretText, withoutPrivateShellRows } from "@orvlet/shared";
import type { ConversationRow, ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";

/**
 * `bundle` is the importable task bundle (specs/task-bundles.md), built by `taskBundleExport.ts`.
 * `snapshot` is the static, read-only web page of specs/conversation-export.md, "Read-only snapshot".
 */
export type ConversationExportFormat = "markdown" | "json" | "html" | "bundle" | "snapshot" | "viewer";

export interface ConversationExportOptions {
  format: ConversationExportFormat;
  /** Include file diffs of edit tools (unified patch hunks). Off by default. */
  includeDiffs?: boolean;
  title: string;
  exportedAt: Date;
  appName?: string;
  /**
   * A read-only snapshot (specs/conversation-export.md): the file says it is a static copy taken at
   * `exportedAt` that does not update when the task continues. Always on for the `snapshot` format.
   */
  snapshot?: boolean;
  /** Absolute path of the session's raw log, when the host knows it. Shown in Markdown only. */
  rawLogPath?: string;
}

export interface ConversationExportTool {
  name: string;
  status: ToolCallRow["status"];
  summary: string;
  diff?: { filePath: string; additions: number; deletions: number; patch: string };
}

export type ConversationExportEntry =
  | { role: "user"; text: string; at: number }
  | { role: "assistant"; text: string; at: number }
  | { role: "tool"; tool: ConversationExportTool; at: number }
  | { role: "subagent"; text: string; subagentType: string; status: string; at: number };

const SUMMARY_MAX = 200;
const SUBJECT_KEYS = ["command", "file_path", "filePath", "path", "url", "pattern", "query", "description", "prompt"];

export function redactExportText(text: string): string {
  return redactSecretText(text);
}

/** The sentence a read-only snapshot carries in every format. */
export function snapshotNotice(takenAt: Date): string {
  return `Read-only snapshot taken ${takenAt.toISOString()}. It is a static copy: it does not update when the task continues, and changing it changes nothing in Orvlet. Known secret patterns and home-folder paths were redacted before it was written.`;
}

/** How many values an export replaced with the redaction marker (shown in the export preview). */
export function countExportRedactions(exported: string): number {
  let count = 0;
  let index = exported.indexOf(SECRET_REDACTION_MARKER);
  while (index >= 0) {
    count += 1;
    index = exported.indexOf(SECRET_REDACTION_MARKER, index + SECRET_REDACTION_MARKER.length);
  }
  return count;
}

function truncate(text: string, max: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}

/** A one-line subject for a tool call: the command, file, URL or query it acted on. Never its output. */
export function summarizeToolCall(row: ToolCallRow): string {
  const input = row.input && typeof row.input === "object" ? (row.input as Record<string, unknown>) : null;
  for (const key of SUBJECT_KEYS) {
    const value = input?.[key];
    if (typeof value === "string" && value.trim()) return truncate(redactExportText(value), SUMMARY_MAX);
  }
  return "";
}

function diffOf(row: ToolCallRow): ConversationExportTool["diff"] | undefined {
  const display = row.output?.display;
  if (!display || display.kind !== "file_diff") return undefined;
  const patch = display.structuredPatch
    .map((hunk) =>
      [`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`, ...hunk.lines].join("\n"),
    )
    .join("\n");
  return {
    filePath: redactExportText(display.filePath),
    additions: display.additions,
    deletions: display.deletions,
    patch: redactExportText(patch),
  };
}

/** Rows in log order → export entries. Reasoning, markers, hooks and artifacts' contents are left out. */
export function collectConversationExportEntries(
  rows: readonly ConversationRow[],
  options: { includeDiffs?: boolean } = {},
): ConversationExportEntry[] {
  const entries: ConversationExportEntry[] = [];
  // Private `!!` turns stay with their owner (specs/composer-context-references.md, "Sharing").
  for (const row of withoutPrivateShellRows(rows).sort((a, b) => a.rowId - b.rowId)) {
    switch (row.kind) {
      case "userInput":
        if (row.origin !== "realUser" && row.origin !== "workflowLaunch") break;
        if (row.text.trim()) entries.push({ role: "user", text: redactExportText(row.text), at: row.createdAt });
        break;
      case "assistantText":
        if (row.text.trim()) entries.push({ role: "assistant", text: redactExportText(row.text), at: row.createdAt });
        break;
      case "toolCall": {
        const diff = options.includeDiffs ? diffOf(row) : undefined;
        entries.push({
          role: "tool",
          at: row.createdAt,
          tool: {
            name: row.toolName,
            status: row.status,
            summary: summarizeToolCall(row),
            ...(diff ? { diff } : {}),
          },
        });
        break;
      }
      case "subagent":
        entries.push({
          role: "subagent",
          subagentType: row.subagentType,
          status: row.status,
          text: redactExportText(row.summaryText),
          at: row.createdAt,
        });
        break;
      default:
        break;
    }
  }
  return entries;
}

function longestFenceRun(text: string): number {
  let longest = 0;
  for (const match of text.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  return longest;
}

export function fenced(text: string, language = ""): string {
  const fence = "`".repeat(Math.max(3, longestFenceRun(text) + 1));
  return `${fence}${language}\n${text}\n${fence}`;
}

export function conversationEntriesToMarkdown(
  entries: readonly ConversationExportEntry[],
  options: Pick<ConversationExportOptions, "title" | "exportedAt" | "appName" | "snapshot" | "rawLogPath">,
): string {
  const lines: string[] = [
    `# ${redactExportText(options.title).replace(/\n/g, " ")}`,
    "",
    `_Exported from ${options.appName ?? "Orvlet"} on ${options.exportedAt.toISOString()}. Credentials and home-folder paths are redacted; tool calls are summarized._`,
    ...(options.snapshot ? ["", `> ${snapshotNotice(options.exportedAt)}`] : []),
    ...(options.rawLogPath?.trim()
      ? ["", `Raw log: \`${redactExportText(options.rawLogPath.trim()).replace(/[`\n]/g, "'")}\``]
      : []),
  ];
  for (const entry of entries) {
    lines.push("");
    if (entry.role === "user") {
      lines.push("## User", "", entry.text);
    } else if (entry.role === "assistant") {
      lines.push("## Assistant", "", entry.text);
    } else if (entry.role === "subagent") {
      lines.push(`> **Subagent** ${entry.subagentType} (${entry.status})`, ...entry.text.split("\n").map((line) => `> ${line}`));
    } else {
      const { tool } = entry;
      const subject = tool.summary ? ` \`${tool.summary.replace(/`/g, "'")}\`` : "";
      lines.push(`> **Tool** ${tool.name}${subject} (${tool.status})`);
      if (tool.diff) {
        lines.push("", `${tool.diff.filePath} (+${tool.diff.additions} −${tool.diff.deletions})`, "", fenced(tool.diff.patch, "diff"));
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

export interface ConversationJsonExport {
  format: "orvlet-conversation";
  version: 1;
  title: string;
  exportedAt: string;
  redacted: true;
  /** Present on a read-only snapshot. */
  snapshot?: { readOnly: true; takenAt: string; notice: string };
  entries: ConversationExportEntry[];
}

export function conversationEntriesToJson(
  entries: readonly ConversationExportEntry[],
  options: Pick<ConversationExportOptions, "title" | "exportedAt" | "snapshot">,
): string {
  const document: ConversationJsonExport = {
    format: "orvlet-conversation",
    version: 1,
    title: redactExportText(options.title),
    exportedAt: options.exportedAt.toISOString(),
    redacted: true,
    ...(options.snapshot
      ? { snapshot: { readOnly: true as const, takenAt: options.exportedAt.toISOString(), notice: snapshotNotice(options.exportedAt) } }
      : {}),
    entries: [...entries],
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

export function buildConversationExport(
  rows: readonly ConversationRow[],
  options: ConversationExportOptions,
): string {
  const entries = collectConversationExportEntries(rows, { includeDiffs: options.includeDiffs });
  const snapshot = options.snapshot === true || options.format === "snapshot";
  const withSnapshot = { ...options, snapshot };
  if (options.format === "json") return conversationEntriesToJson(entries, withSnapshot);
  if (options.format === "viewer") return conversationEntriesToViewerHtml(entries, withSnapshot);
  if (options.format === "html" || options.format === "snapshot") return conversationEntriesToHtml(entries, withSnapshot);
  return conversationEntriesToMarkdown(entries, withSnapshot);
}

/** A file name safe on every platform: the title's words, then the date. */
export function conversationExportFileName(title: string, format: ConversationExportFormat, date: Date): string {
  const slug =
    title
      .normalize("NFKD")
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .slice(0, 60)
      .replace(/-+$/g, "") || "conversation";
  const day = date.toISOString().slice(0, 10);
  if (format === "bundle") return `${slug}-${day}.orvlet-task.json`;
  if (format === "snapshot") return `${slug}-${day}-snapshot.html`;
  if (format === "viewer") return `${slug}-${day}-viewer.html`;
  return `${slug}-${day}.${format === "json" ? "json" : format === "html" ? "html" : "md"}`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const HTML_STYLE = [
  "body{font:15px/1.55 -apple-system,BlinkMacSystemFont,'Helvetica Neue',sans-serif;max-width:860px;margin:32px auto;padding:0 16px;color:#1d1d1f;background:#fff}",
  "@media (prefers-color-scheme:dark){body{color:#f2f2f2;background:#1c1c1e}.msg{border-color:#3a3a3c}.tool,.note{color:#a1a1a6}pre{background:#2c2c2e}}",
  "h1{font-size:22px;margin:0 0 4px}.note{color:#6e6e73;font-size:13px;margin:0 0 24px}",
  ".msg{border:1px solid #d2d2d7;border-radius:10px;padding:12px 14px;margin:0 0 12px}",
  ".role{font-weight:600;font-size:13px;margin:0 0 6px}.text{white-space:pre-wrap;overflow-wrap:anywhere;margin:0}",
  ".tool{color:#6e6e73;font-size:13px;margin:0 0 10px}code,pre{font:12.5px ui-monospace,Menlo,monospace}",
  "pre{background:#f5f5f7;border-radius:8px;padding:10px;overflow-x:auto;white-space:pre}",
].join("");

/**
 * One self-contained HTML page: inline style, no scripts, no remote resources, and a policy that
 * forbids loading anything, so opening the saved file makes no network request.
 */
export function conversationEntriesToHtml(
  entries: readonly ConversationExportEntry[],
  options: Pick<ConversationExportOptions, "title" | "exportedAt" | "appName" | "snapshot">,
): string {
  const title = escapeHtml(redactExportText(options.title).replace(/\n/g, " "));
  const body: string[] = [];
  for (const entry of entries) {
    if (entry.role === "user" || entry.role === "assistant") {
      const role = entry.role === "user" ? "User" : "Assistant";
      body.push(`<section class="msg"><p class="role">${role}</p><p class="text">${escapeHtml(entry.text)}</p></section>`);
    } else if (entry.role === "subagent") {
      body.push(
        `<section class="msg"><p class="role">Subagent ${escapeHtml(entry.subagentType)} (${escapeHtml(entry.status)})</p><p class="text">${escapeHtml(entry.text)}</p></section>`,
      );
    } else {
      const { tool } = entry;
      const subject = tool.summary ? ` <code>${escapeHtml(tool.summary)}</code>` : "";
      body.push(`<p class="tool">Tool ${escapeHtml(tool.name)}${subject} (${escapeHtml(tool.status)})</p>`);
      if (tool.diff) {
        body.push(
          `<p class="tool">${escapeHtml(tool.diff.filePath)} (+${tool.diff.additions} −${tool.diff.deletions})</p><pre>${escapeHtml(tool.diff.patch)}</pre>`,
        );
      }
    }
  }
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">`,
    '<meta name="referrer" content="no-referrer">',
    ...(options.snapshot ? [`<meta name="orvlet-snapshot" content="read-only; taken ${escapeHtml(options.exportedAt.toISOString())}">`] : []),
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${title}</title>`,
    `<style>${HTML_STYLE}</style>`,
    "</head>",
    "<body>",
    `<h1>${title}</h1>`,
    `<p class="note">Exported from ${escapeHtml(options.appName ?? "Orvlet")} on ${escapeHtml(options.exportedAt.toISOString())}. Credentials and home-folder paths are redacted; tool calls are summarized. This file was saved on this Mac and was not uploaded anywhere.</p>`,
    ...(options.snapshot ? [`<p class="note snapshot" role="note"><strong>Read-only snapshot.</strong> ${escapeHtml(snapshotNotice(options.exportedAt))}</p>`] : []),
    ...body,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

/**
 * The inline script of the interactive viewer (row 2407). It only reads the page's own elements: a
 * search box and role filters hide entries, "With diffs" keeps tool calls that carry a diff, and the
 * expand and collapse buttons open or close every `details`. No network, storage, eval or navigation.
 */
const VIEWER_SCRIPT = `(function(){
var q=document.getElementById("q"),shown=document.getElementById("shown");
var boxes=document.querySelectorAll("[data-role-filter]");
var diffOnly=document.getElementById("diff-only");
var entries=document.querySelectorAll("[data-entry]");
function apply(){
var term=q.value.trim().toLowerCase(),on={};
for(var i=0;i<boxes.length;i++){on[boxes[i].getAttribute("data-role-filter")]=boxes[i].checked;}
var n=0;
for(var j=0;j<entries.length;j++){
var e=entries[j],role=e.getAttribute("data-entry");
var ok=on[role]!==false;
if(ok&&diffOnly.checked&&e.getAttribute("data-has-diff")!=="1")ok=false;
if(ok&&term&&e.textContent.toLowerCase().indexOf(term)<0)ok=false;
e.hidden=!ok;if(ok)n++;}
shown.textContent=n+" of "+entries.length+" entries";}
q.addEventListener("input",apply);diffOnly.addEventListener("change",apply);
for(var b=0;b<boxes.length;b++){boxes[b].addEventListener("change",apply);}
function setOpen(open){var d=document.querySelectorAll("details");for(var k=0;k<d.length;k++){d[k].open=open;}}
document.getElementById("expand").addEventListener("click",function(){setOpen(true);});
document.getElementById("collapse").addEventListener("click",function(){setOpen(false);});
apply();})();`;

function randomNonce(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/[^A-Za-z0-9]/g, "");
}

const VIEWER_STYLE = [
  ".bar{position:sticky;top:0;background:inherit;padding:8px 0;border-bottom:1px solid #d2d2d7;margin:0 0 16px;display:flex;flex-wrap:wrap;gap:10px;align-items:center;font-size:13px}",
  ".bar input[type=search]{font:inherit;padding:4px 8px;min-width:200px}",
  "details.tool{margin:0 0 10px;font-size:13px}details.tool>summary{cursor:pointer;color:#6e6e73}details.tool pre{margin:8px 0 0}",
  "[hidden]{display:none!important}",
].join("");

/**
 * The interactive viewer (row 2407): the same redacted content as the web page, with a search box,
 * role filters, a "with diffs" filter, collapsible tool calls (diffs inside) and expand/collapse all.
 * One file, inline style, one inline script allowed by a per-file nonce, no remote resource
 * (`default-src 'none'`), so opening it makes no network request and only the viewer's own script runs.
 */
export function conversationEntriesToViewerHtml(
  entries: readonly ConversationExportEntry[],
  options: Pick<ConversationExportOptions, "title" | "exportedAt" | "appName" | "snapshot">,
): string {
  const title = escapeHtml(redactExportText(options.title).replace(/\n/g, " "));
  const nonce = randomNonce();
  const body: string[] = [];
  for (const entry of entries) {
    if (entry.role === "user" || entry.role === "assistant") {
      const role = entry.role === "user" ? "User" : "Assistant";
      body.push(
        `<section class="msg" data-entry="${entry.role}"><p class="role">${role}</p><p class="text">${escapeHtml(entry.text)}</p></section>`,
      );
    } else if (entry.role === "subagent") {
      body.push(
        `<section class="msg" data-entry="subagent"><p class="role">Subagent ${escapeHtml(entry.subagentType)} (${escapeHtml(entry.status)})</p><p class="text">${escapeHtml(entry.text)}</p></section>`,
      );
    } else {
      const { tool } = entry;
      const subject = tool.summary ? ` <code>${escapeHtml(tool.summary)}</code>` : "";
      const head = `<summary>Tool ${escapeHtml(tool.name)}${subject} (${escapeHtml(tool.status)})</summary>`;
      const diff = tool.diff
        ? `<p class="tool">${escapeHtml(tool.diff.filePath)} (+${tool.diff.additions} −${tool.diff.deletions})</p><pre>${escapeHtml(tool.diff.patch)}</pre>`
        : "";
      body.push(`<details class="tool" data-entry="tool" data-has-diff="${tool.diff ? "1" : "0"}">${head}${diff}</details>`);
    }
  }
  const roleBox = (role: string, label: string) =>
    `<label><input type="checkbox" data-role-filter="${role}" checked> ${label}</label>`;
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">`,
    '<meta name="referrer" content="no-referrer">',
    ...(options.snapshot ? [`<meta name="orvlet-snapshot" content="read-only; taken ${escapeHtml(options.exportedAt.toISOString())}">`] : []),
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${title}</title>`,
    `<style>${HTML_STYLE}${VIEWER_STYLE}</style>`,
    "</head>",
    "<body>",
    `<h1>${title}</h1>`,
    `<p class="note">Exported from ${escapeHtml(options.appName ?? "Orvlet")} on ${escapeHtml(options.exportedAt.toISOString())}. Credentials and home-folder paths are redacted; tool calls are summarized. This file was saved on this Mac and was not uploaded anywhere. It loads nothing from the network.</p>`,
    `<div class="bar" role="search"><input id="q" type="search" placeholder="Search this conversation" aria-label="Search this conversation">${roleBox("user", "User")}${roleBox("assistant", "Assistant")}${roleBox("tool", "Tool calls")}${roleBox("subagent", "Subagents")}<label><input id="diff-only" type="checkbox"> With diffs</label><button id="expand" type="button">Expand all</button><button id="collapse" type="button">Collapse all</button><span id="shown" aria-live="polite"></span></div>`,
    ...body,
    `<script nonce="${nonce}">${VIEWER_SCRIPT}</script>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}
