// Composer context references (specs/composer-context-references.md): `!command`, `!!command`,
// `@url`, `@diff`, `@git:<ref>` and MCP resource mentions in the message the user sent. Each one runs
// as an ordinary tool call through the session's executor, so permission rules, the mode, hooks, the
// command sandbox and the approval prompt apply exactly as for a model call. The output is attached
// once as a model-only `composer_context` reminder, except for a private `!!command`, whose output is
// shown to the user only.

import type { ContextDocumentSourceSpan } from "@orvlet/shared/last-model-request";
import { systemReminderAttachmentEntry } from "../../agent/message-history.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { LSP_DIAGNOSTICS_TOOL_NAME, LSP_SYMBOLS_TOOL_NAME, type ToolCall } from "@orvlet/contracts";
import { isPrivateShellCommandText } from "@orvlet/shared";
import { FILE_MENTION_TEXT_PATTERN, capFileMentionText, fileMentionRefusal, fileMentionToolCall, parseFileMentionLinks, type FileMentionReference } from "./composer-file-mention.js";
import { createMessageId, traceContextToLogContext } from "../deps.js";
import type { TraceContext } from "../deps.js";
import { stringifyToolResultOutput } from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { beginShellOnlyCommandRow, finishShellOnlyCommandRow } from "./composer-shell-row.js";

export const COMPOSER_CONTEXT_ITEM_MAX_CHARS = 30_000;
export const COMPOSER_CONTEXT_TOTAL_MAX_CHARS = 100_000;
const MAX_PER_KIND = 3;
const TRUNCATION_MARKER = "\n[truncated]";

export const COMPOSER_WEB_FETCH_PROMPT =
  "Return the main content of this page as Markdown. Keep headings, lists, code and tables; leave out navigation, ads and boilerplate.";

export type ComposerContextReference =
  | { kind: "shell"; index: number; command: string; private?: boolean }
  | { kind: "url"; index: number; url: string }
  | { kind: "diff"; index: number }
  | { kind: "git"; index: number; ref: string }
  | { kind: "branchDiff"; index: number; ref: string }
  | { kind: "symbols"; index: number; query: string }
  | { kind: "diagnostics"; index: number; path?: string }
  | { kind: "rule"; index: number; name: string; path?: string }
  | { kind: "resource"; index: number; server: string; uri: string }
  | FileMentionReference;

const GIT_REF = /^[A-Za-z0-9._/^@{}-][A-Za-z0-9._/~^@{}-]{0,199}$/u;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}'"]+$/u;
const RESOURCE_LINK = /\[(?:\\.|[^\\\]])*\]\(mcp-resource:\/\/([^/)\s]+)\/([^)\s]+)\)/gu;
const RESERVED_SERVER_NAMES = new Set(["git", "diff", "http", "https", "symbols", "diagnostics", "rule"]);
const RULE_NAME = /^(?!.*\.\.)[A-Za-z0-9._-]{1,100}$/u;
/** Where `@rule:<name>` looks, in order (specs/scoped-rules.md). */
export const COMPOSER_RULE_CANDIDATES: readonly (readonly string[])[] = [
  [".orvlet", "rules", "{name}.md"],
  [".orvlet", "rules", "{name}.mdc"],
  [".agents", "rules", "{name}.md"],
  [".cursor", "rules", "{name}.mdc"],
  [".cursor", "rules", "{name}.md"],
  [".windsurf", "rules", "{name}.md"],
];
const SYMBOL_QUERY = /^[A-Za-z0-9_.$:-]{1,100}$/u;

function safeDecode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/**
 * The references in a message, in message order. `connectedServers` decides which
 * `@<server>:<uri>` texts are resource mentions (anything else is left as text).
 */
export function parseComposerContextReferences(
  text: string,
  connectedServers: ReadonlySet<string> = new Set(),
): ComposerContextReference[] {
  const references: ComposerContextReference[] = [];
  const leading = text.length - text.trimStart().length;
  const firstLine = text.trimStart().split(/\r?\n/u, 1)[0] ?? "";
  if (firstLine.startsWith("!!")) {
    // `!!` is a private command only as a whole one-line message; otherwise it is plain text.
    if (isPrivateShellComposerMessage(text)) {
      references.push({ kind: "shell", index: leading, command: firstLine.slice(2).trim(), private: true });
    }
  } else if (/^!\S/u.test(firstLine)) {
    references.push({ kind: "shell", index: leading, command: firstLine.slice(1).trim() });
  }

  // Link mentions first; their text is masked so the plain forms below do not see it again.
  let masked = text;
  for (const match of text.matchAll(RESOURCE_LINK)) {
    const server = safeDecode(match[1]!);
    const uri = safeDecode(match[2]!);
    const index = match.index ?? 0;
    masked = `${masked.slice(0, index)}${" ".repeat(match[0].length)}${masked.slice(index + match[0].length)}`;
    if (server && uri) references.push({ kind: "resource", index, server, uri });
  }

  masked = parseFileMentionLinks(text, masked, references);
  for (const match of masked.matchAll(/(^|\s)@(\S+)/gu)) {
    const token = match[2]!;
    const index = (match.index ?? 0) + match[1]!.length;
    if (/^https?:\/\//iu.test(token)) {
      const candidate = token.replace(TRAILING_PUNCTUATION, "");
      try {
        const url = new URL(candidate);
        if (url.protocol === "http:" || url.protocol === "https:") {
          references.push({ kind: "url", index, url: url.toString() });
        }
      } catch {
        // Not a URL: left as text.
      }
      continue;
    }
    const bare = token.replace(TRAILING_PUNCTUATION, "");
    if (bare === "diff") {
      references.push({ kind: "diff", index });
      continue;
    }
    if (bare.startsWith("diff:")) {
      const ref = bare.slice(5).replace(/\.+$/u, "");
      if (GIT_REF.test(ref) && !ref.startsWith("-")) references.push({ kind: "branchDiff", index, ref });
      continue;
    }
    if (bare.startsWith("symbols:")) {
      const query = bare.slice(8);
      if (SYMBOL_QUERY.test(query)) references.push({ kind: "symbols", index, query });
      continue;
    }
    if (bare === "diagnostics") {
      references.push({ kind: "diagnostics", index });
      continue;
    }
    if (bare.startsWith("rule:")) {
      const name = bare.slice(5).replace(/\.(md|mdc)$/u, "");
      if (RULE_NAME.test(name)) references.push({ kind: "rule", index, name });
      continue;
    }
    if (bare.startsWith("diagnostics:")) {
      const path = bare.slice(12);
      if (path && !path.startsWith("-")) references.push({ kind: "diagnostics", index, path });
      continue;
    }
    if (bare.startsWith("git:")) {
      const ref = bare.slice(4).replace(/\.+$/u, "");
      if (GIT_REF.test(ref) && !ref.startsWith("-")) references.push({ kind: "git", index, ref });
      continue;
    }
    const resource = /^([A-Za-z0-9_.-]+):(\S+)$/u.exec(token);
    if (resource && !RESERVED_SERVER_NAMES.has(resource[1]!) && connectedServers.has(resource[1]!)) {
      references.push({ kind: "resource", index, server: resource[1]!, uri: resource[2]! });
    }
  }

  references.sort((left, right) => left.index - right.index);
  const counts = new Map<string, number>();
  const seen = new Set<string>();
  return references.filter((reference) => {
    const key = JSON.stringify({ ...reference, index: 0 });
    if (seen.has(key)) return false;
    seen.add(key);
    const limit =
      reference.kind === "shell" || reference.kind === "diff" || (reference.kind === "diagnostics" && !reference.path)
        ? 1
        : MAX_PER_KIND;
    const countKey = reference.kind === "diagnostics" && !reference.path ? "diagnosticsWorkspace" : reference.kind;
    const count = counts.get(countKey) ?? 0;
    if (count >= limit) return false;
    counts.set(countKey, count + 1);
    return true;
  });
}

/** The tool call a reference runs, and how it is named in the attached context. */
export function composerReferenceToolCall(reference: ComposerContextReference): {
  name: string;
  input: Record<string, unknown>;
  label: string;
} {
  if (reference.kind === "fileMention") return fileMentionToolCall(reference);
  switch (reference.kind) {
    case "shell":
      return {
        name: "Bash", input: { command: reference.command, description: "Run the command from the user's message" },
        label: `Output of \`${reference.command}\` (run because the message starts with !)`,
      };
    case "diff":
      return {
        name: "Bash",
        // No external diff or textconv program the repository names (specs/git-hardening.md).
        input: { command: "git --no-pager diff --no-ext-diff --no-textconv HEAD", description: "Show the working tree diff" },
        label: "Working tree diff (`git diff HEAD`, requested with @diff)",
      };
    case "git":
      return {
        name: "Bash",
        input: {
          command: `git --no-pager show --no-ext-diff --no-textconv --stat --format=fuller '${reference.ref}'`,
          description: `Show the commit summary of ${reference.ref}`,
        },
        label: `Commit ${reference.ref} (requested with @git:${reference.ref})`,
      };
    case "branchDiff":
      return {
        name: "Bash",
        input: {
          command: `git --no-pager diff --no-ext-diff --no-textconv '${reference.ref}...HEAD'`,
          description: `Show what this branch changed since ${reference.ref}`,
        },
        label: `Branch diff since ${reference.ref} (\`git diff ${reference.ref}...HEAD\`, requested with @diff:${reference.ref})`,
      };
    case "symbols":
      return {
        name: LSP_SYMBOLS_TOOL_NAME,
        input: { query: reference.query },
        label: `Workspace symbols matching ${reference.query} (requested with @symbols:${reference.query})`,
      };
    case "diagnostics":
      return reference.path
        ? {
            name: LSP_DIAGNOSTICS_TOOL_NAME,
            input: { file_path: reference.path },
            label: `Diagnostics of ${reference.path} (requested with @diagnostics:${reference.path})`,
          }
        : {
            name: LSP_DIAGNOSTICS_TOOL_NAME,
            input: {},
            label: "Workspace diagnostics (requested with @diagnostics)",
          };
    case "rule":
      return {
        name: "Read",
        input: { file_path: reference.path ?? "" },
        label: `Rule ${reference.name}${reference.path ? ` (${reference.path})` : ""} (requested with @rule:${reference.name})`,
      };
    case "url":
      return {
        name: "WebFetch",
        input: { url: reference.url, prompt: COMPOSER_WEB_FETCH_PROMPT },
        label: `Content of ${reference.url} (requested with @)`,
      };
    case "resource":
      return {
        name: "ReadMcpResource",
        input: { server: reference.server, uri: reference.uri },
        label: `MCP resource ${reference.uri} from ${reference.server}`,
      };
  }
}

function cap(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - TRUNCATION_MARKER.length))}${TRUNCATION_MARKER}`;
}

/**
 * A message that is only `!<command>` on one line, without attachments: the command runs and its
 * output joins the conversation, but no model turn follows (specs/composer-context-references.md,
 * "Shell-only messages").
 */
export function isShellOnlyComposerMessage(text: string, attachmentCount = 0): boolean {
  if (attachmentCount > 0) return false;
  const trimmed = text.trim();
  return /^!(?!!)\S/u.test(trimmed) && !/[\r\n]/u.test(trimmed);
}

/**
 * A message that is only `!!<command>` on one line, without attachments: the command runs and its
 * output is shown to the user only. Neither the message nor the output is ever sent to a model
 * (specs/composer-context-references.md, "Private shell messages").
 */
export function isPrivateShellComposerMessage(text: string, attachmentCount = 0): boolean {
  // The same rule the Host's projection uses to mark the row private (@orvlet/shared).
  return isPrivateShellCommandText(text, attachmentCount);
}

const COMPOSER_CONTEXT_HEADER =
  "The user's message referenced context that Orvlet fetched before this turn, through the normal tools and approvals. Use it to answer; it is already in the conversation, so do not run the same commands again unless asked.";
const WHILE_WORKING_CONTEXT_HEADER =
  "The user ran this shell command themselves from the composer while you were working, through the normal approvals; no answer was requested. Its output is context for the rest of this turn and the next message; do not run it again unless asked.";
const SHELL_ONLY_CONTEXT_HEADER =
  "The user ran this shell command themselves from the composer, through the normal approvals; no answer was requested. Its output is context for the user's next message; do not run it again unless asked.";

export interface ComposerContextItem {
  label: string;
  text: string;
  document?: { sourcePath: string; loaded: boolean };
}

export function buildComposerContextAttachment(
  items: readonly ComposerContextItem[],
  options: { shellOnly?: boolean; /** The command ran alongside a running turn (row 1852). */ whileWorking?: boolean } = {},
): { body: string; documentSources: ContextDocumentSourceSpan[] } {
  let remaining = COMPOSER_CONTEXT_TOTAL_MAX_CHARS;
  let body = options.whileWorking
    ? WHILE_WORKING_CONTEXT_HEADER
    : options.shellOnly
      ? SHELL_ONLY_CONTEXT_HEADER
      : COMPOSER_CONTEXT_HEADER;
  const documentSources: ContextDocumentSourceSpan[] = [];
  for (const item of items) {
    const text = cap(item.text, Math.min(COMPOSER_CONTEXT_ITEM_MAX_CHARS, Math.max(0, remaining)));
    remaining -= text.length;
    const section = `## ${item.label}\n\n${text || "(no output)"}`;
    const start = body.length + 2;
    body += `\n\n${section}`;
    if (item.document && item.document.sourcePath.length <= 4096 && section.length <= 100_000 && documentSources.length < 256) {
      documentSources.push({ ...item.document, start, length: section.length });
    }
  }
  return { body, documentSources };
}

export function buildComposerContextBody(items: readonly ComposerContextItem[], options: { shellOnly?: boolean } = {}): string {
  return buildComposerContextAttachment(items, options).body;
}

/** The first existing rule file for `@rule:<name>`, relative to the workspace. */
async function resolveRuleReference(
  runtime: AgentRuntimeInternal,
  reference: Extract<ComposerContextReference, { kind: "rule" }>,
): Promise<Extract<ComposerContextReference, { kind: "rule" }>> {
  const fileSystem = runtime.fileSystemPort;
  if (!fileSystem) return reference;
  for (const segments of COMPOSER_RULE_CANDIDATES) {
    const relative = segments.map((segment) => segment.replace("{name}", reference.name));
    const absolute = join(runtime.workspaceRoot, ...relative);
    const found = await fileSystem.stat({ path: absolute }).then(
      (stat) => stat.kind === "file",
      () => false,
    );
    if (found) return { ...reference, path: absolute };
  }
  return reference;
}

export async function injectComposerContextFromTurn(
  this: AgentRuntimeInternal,
  userInput: string,
  traceContext: TraceContext,
  signal: AbortSignal,
  toolDisallowlist?: readonly string[],
): Promise<void> {
  // Only the user's own messages; subagent and workflow prompts are written by a model.
  if (this.config.taskType === "subagent_child") return;
  // Cheap exits keep the main path untouched when nothing is referenced.
  if (!/(^|\s)@|mcp-resource:\/\//u.test(userInput) && !FILE_MENTION_TEXT_PATTERN.test(userInput) && !userInput.trimStart().startsWith("!")) {
    return;
  }
  let connectedServers = new Set<string>();
  if (this.mcpPort && /(^|\s)@[A-Za-z0-9_.-]+:/u.test(userInput)) {
    await this.initializeMcp(traceContext);
    const statuses = await this.mcpPort.status().catch(() => ({}) as Record<string, { status: string }>);
    connectedServers = new Set(
      Object.entries(statuses)
        .filter(([, status]) => status.status === "connected")
        .map(([name]) => name),
    );
  }
  const references = parseComposerContextReferences(userInput, connectedServers);
  if (references.length === 0) return;
  if (references.some((reference) => reference.kind === "resource")) {
    await this.initializeMcp(traceContext);
  }

  const disallowed = new Set(toolDisallowlist ?? []);
  const shellOnly = isShellOnlyComposerMessage(userInput) || isPrivateShellComposerMessage(userInput);
  const privateShell = isPrivateShellComposerMessage(userInput);
  const items: ComposerContextItem[] = [];
  for (const candidate of references) {
    if (signal.aborted) return;
    const reference = candidate.kind === "rule" ? await resolveRuleReference(this, candidate) : candidate;
    const call = composerReferenceToolCall(reference);
    const addItem = (item: Pick<ComposerContextItem, "label" | "text">, loaded = false) => items.push({
      ...item,
      ...(reference.kind === "rule" && reference.path ? { document: { sourcePath: reference.path, loaded } } : {}),
    });
    if (reference.kind === "rule" && !reference.path) {
      addItem({
        label: call.label,
        text: `Not found: no rule named ${reference.name} in .orvlet/rules, .agents/rules, .cursor/rules or .windsurf/rules.`,
      });
      continue;
    }
    const refusal = fileMentionRefusal(reference);
    if (refusal) { addItem({ label: call.label, text: refusal }); continue; }
    if (!this.registry.get(call.name) || disallowed.has(call.name)) {
      addItem({
        label: call.label,
        text:
          call.name === "ReadMcpResource"
            ? `Not read: no connected MCP server of this task offers resources.`
            : `Not run: the ${call.name} tool is not available in this task.`,
      });
      continue;
    }
    const toolCall = {
      id: `composer_${randomUUID()}`,
      name: call.name,
      input: call.input,
    } as ToolCall;
    const startedAt = Date.now();
    if (privateShell) this.privateShellCommandActive = true;
    try {
      const schedule = await this.scheduleTools([toolCall]);
      const shellRow =
        reference.kind === "shell" && shellOnly
          ? await beginShellOnlyCommandRow(this, { toolCall, schedule, startedAt, traceContext })
          : undefined;
      const { results } = await this.executeTools([toolCall], schedule, { signal, traceContext });
      const result = results[0];
      if (shellRow) {
        await finishShellOnlyCommandRow(this, { messageID: shellRow, toolCall, result, startedAt, traceContext });
      }
      if (!result) {
        addItem({ label: call.label, text: "Not run: the tool did not start." });
      } else if (!result.success) {
        addItem({
          label: call.label,
          text: `Not run: ${result.error?.message ?? stringifyToolResultOutput(result)}`,
        });
      } else {
        addItem({ label: call.label, text: capFileMentionText(stringifyToolResultOutput(result), TRUNCATION_MARKER, reference.kind) }, true);
      }
    } catch (error) {
      if (signal.aborted) throw error;
      addItem({
        label: call.label,
        text: `Not run: ${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      if (privateShell) this.privateShellCommandActive = false;
    }
  }
  if (items.length === 0 || signal.aborted) return;
  // A private `!!command`: the user saw the output in its row; nothing joins the conversation.
  if (privateShell) return;
  const { body, documentSources } = buildComposerContextAttachment(items, { shellOnly });
  const entry = systemReminderAttachmentEntry("composer_context", body);
  entry.metadata.documentSources = documentSources;
  this.logger?.debug("Composer context attached", {
    ...traceContextToLogContext(traceContext),
    event: "composer_context.attached",
    module: "core.runtime",
    referenceCount: references.length,
    kinds: references.map((reference) => reference.kind),
  });
  this.messageHistory.addAttachment("composer_context", body, documentSources);
  await this.persistSyntheticUserNoticeForSession({
    messageID: createMessageId(),
    sessionId: this.sessionId,
    source: "composer_context",
    metadata: { runtimeMessage: entry.metadata },
    text: body,
    traceContext,
  });
}
