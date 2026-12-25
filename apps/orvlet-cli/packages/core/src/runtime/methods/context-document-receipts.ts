// Observe existing loaded context. This projection never reads files or activates a source.
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import type { ModelContextDocumentCandidate, ModelMessageContent } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import { buildInstructionSourceContent, normalizedInstructionSources } from "../../context/sections/request-user-context.js";
import { sanitizeInheritedText, singleLine } from "../../context/sections/inherited-instructions.js";

export const DOCUMENT_RECEIPT_LIMIT = 256;
export const DOCUMENT_MATCH_TEXT_LIMIT = 1024 * 1024;

const revision = (text: string) => createHash("sha256").update(text).digest("hex");

function textParts(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(textParts);
  if (value && typeof value === "object") {
    const block = value as { text?: unknown; content?: unknown };
    return [...textParts(block.text), ...textParts(block.content)];
  }
  return [];
}

/** Bounded transient candidates. The adapter discards matchText after exact wire verification. */
export function buildRequestDocumentCandidates(
  runtime: Pick<AgentRuntimeInternal, "config" | "contextSourceSnapshot">,
  sourceEntries: readonly (RuntimeMessageEntry | undefined)[],
  requestMessages: readonly { content: ModelMessageContent }[] = [],
): { entries: ModelContextDocumentCandidate[]; omitted: number } {
  const entries = sourceEntries.filter((entry): entry is RuntimeMessageEntry => Boolean(entry));
  const currentText = [...requestMessages.flatMap((message) => textParts(message.content)), ...entries.flatMap((entry) => "content" in entry ? [entry.content] : textParts(entry.message.content))];
  const documents = new Map<string, ModelContextDocumentCandidate>();
  let omitted = runtime.config.inheritedContext?.documentSources?.omitted ?? 0;
  let matchingChars = 0;
  function observe(candidate: ModelContextDocumentCandidate, matchText?: string) {
    delete candidate.matchText;
    const present = matchText && currentText.some((text) => text.includes(matchText));
    if (matchText) candidate.sliceRevision = revision(matchText);
    if (present) {
      candidate.state = "selected";
      candidate.reason = "Selected in the current request context; wire delivery is not yet proved.";
      if (matchingChars + matchText.length <= DOCUMENT_MATCH_TEXT_LIMIT) {
        matchingChars += matchText.length;
        candidate.matchText = matchText;
      } else {
        candidate.reason = "Selected; the document matching budget was exceeded, so delivery is unproved.";
      }
    }
    if (!documents.has(candidate.sourcePath) && documents.size >= DOCUMENT_RECEIPT_LIMIT) { omitted++; return; }
    documents.set(candidate.sourcePath, candidate);
  }
  const bundle = runtime.config.inheritedContext;
  for (const source of bundle?.documentSources?.entries ?? []) {
    const configured = source.status === "active" || (source.status === "notLoaded" && source.activation.mode === "manual");
    observe({
      sourcePath: source.sourcePath,
      activation: source.activation.mode,
      activationReason: source.activation.mode === "glob" ? `Matching file required: ${source.activation.globs.join(", ")}` : `Configured ${source.activation.mode} source`,
      ...(source.observedRevision ? { observedRevision: source.observedRevision } : {}),
      state: configured ? "configured" : "unavailable",
      reason: configured ? `Configured; document content has not been selected.${source.reason ? ` Loader decision: ${source.reason}` : ""}` : source.reason ?? `Withheld by the existing loader: ${source.status}`,
    });
  }
  const instructions = runtime.config.subagentContext?.userInstructions ?? runtime.contextSourceSnapshot?.userInstructions;
  for (const source of instructions ? normalizedInstructionSources(instructions) : []) {
    const content = source.notLoaded ? undefined : buildInstructionSourceContent(source) ?? undefined;
    observe({ sourcePath: source.filePath, activation: "always", activationReason: `${source.scope} instruction snapshot`,
      state: source.notLoaded ? "unavailable" : "configured", reason: source.notLoaded ? "Not loaded by the existing instruction budget." : "Instruction snapshot is not selected in this request." }, content);
  }
  for (const source of bundle?.instructions ?? []) {
    const previous = documents.get(source.sourcePath);
    const content = sanitizeInheritedText(source.text);
    const rendered = content ? `## ${singleLine(source.label)}\nContents of ${singleLine(source.sourcePath)} (the user's project instructions):\n\n${content}` : undefined;
    observe({ ...previous, sourcePath: source.sourcePath, activation: "always", activationReason: "Always instruction selected by the existing inheritance loader",
      state: "configured", reason: "The instruction is configured but absent from the current request." }, rendered);
  }
  for (const source of bundle?.scopedRules ?? []) {
    const previous = documents.get(source.sourcePath);
    const attachment = entries.find((entry) => "content" in entry && entry.metadata.source === "scoped_rule" && entry.metadata.documentSources?.some((document) => document.sourcePath === source.sourcePath && document.loaded));
    observe({ ...previous, sourcePath: source.sourcePath, activation: "glob", activationReason: attachment && "content" in attachment ? attachment.content.split("\n")[0]!.slice(0, 1024) : `Matching file required: ${source.globs.join(", ")}`,
      state: "configured", reason: "No matching scoped-rule reminder is in the current request." }, attachment && "content" in attachment ? attachment.content : undefined);
  }
  const readPaths = new Map<string, string>();
  for (const entry of entries) {
    if (!("message" in entry)) continue;
    for (const call of entry.message.toolCalls ?? []) {
      const path = call.input && typeof call.input === "object" ? (call.input as { file_path?: unknown }).file_path : undefined;
      if (call.name === "Read" && typeof path === "string") readPaths.set(call.id, resolve(runtime.config.workingDirectory ?? ".", path));
    }
  }
  for (const entry of entries) {
    if (!("message" in entry) || !entry.message.toolCallId) continue;
    const sourcePath = readPaths.get(entry.message.toolCallId);
    const source = sourcePath ? documents.get(sourcePath) : undefined;
    if (!sourcePath || !source) continue;
    const failed = entry.message.isError === true;
    if (failed && source.state === "selected") continue;
    observe({ ...source, activationReason: `Agent Read of a configured ${source.activation} source`, state: failed ? "unavailable" : "selected",
      reason: failed ? "The document Read was refused or failed; its content was not loaded." : "Existing Read result selected." }, failed ? undefined : textParts(entry.message.content).join("\n"));
  }
  for (const entry of entries) {
    if (!("content" in entry)) continue;
    if (entry.metadata.source === "nested_agents_md") {
      for (const source of entry.metadata.documentSources ?? []) {
        observe({ sourcePath: source.sourcePath, activation: "nested", activationReason: "Instruction file for a successfully touched folder",
          state: source.loaded ? "selected" : "unavailable", reason: source.loaded ? "Nested instruction selected." : "Withheld by the existing nested instruction safety scan." }, source.loaded ? entry.content : undefined);
      }
    }
    if (entry.metadata.source === "composer_context") {
      for (const source of entry.metadata.documentSources ?? []) {
        if (source.start < 0 || source.length <= 0 || source.start + source.length > entry.content.length) continue;
        const previous = documents.get(source.sourcePath);
        if (!source.loaded && previous?.state === "selected") continue;
        observe({ ...previous, sourcePath: source.sourcePath, activation: previous?.activation ?? "mentioned", activationReason: "Explicit user @rule mention through the ordinary Read tool",
          state: source.loaded ? "selected" : "unavailable", reason: source.loaded ? "Mentioned rule selected." : "The mentioned rule read was refused or failed; its content was not attached." }, source.loaded ? entry.content.slice(source.start, source.start + source.length) : undefined);
      }
    }
  }
  return { entries: [...documents.values()], omitted };
}
