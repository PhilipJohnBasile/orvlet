/**
 * Pure helpers of the file editor's AI completions (specs/inline-tab-completion.md): FIM prompt
 * formats and stop tokens, the chat-path instruction, shaping a model's answer into ghost text,
 * and Tab-to-jump over a closing delimiter. The model request itself is made by the Local Host.
 */

import { COMPLETION_CONTEXT_CHARS, COMPLETION_CONTEXT_FILES } from "./editorCompletions.js";
import { isNonianModelId, isNonianScaleEngineModel, isWispModelId } from "./wisp-library.js";

export type FimModelFormat = "deepseek" | "qwen" | "starcoder";

// DeepSeek Coder's FIM special tokens use fullwidth vertical bars (U+FF5C) and U+2581.
const FULLWIDTH_BAR = String.fromCodePoint(0xff5c);
const LOWER_EIGHTH = String.fromCodePoint(0x2581);
const deepseekToken = (name: string) => `<${FULLWIDTH_BAR}fim${LOWER_EIGHTH}${name}${FULLWIDTH_BAR}>`;
const DEEPSEEK_FIM_BEGIN = deepseekToken("begin");
const DEEPSEEK_FIM_HOLE = deepseekToken("hole");
const DEEPSEEK_FIM_END = deepseekToken("end");

export interface FimRepoContext {
  activeFile: string;
  files: readonly { name: string; text: string }[];
}

export function neutralizeFimText(text: string): string {
  return text.replaceAll(String.fromCharCode(0), "").replace(
    /<(?=[|｜]|\/?(?:fim_\w+|file_sep|filename|reponame|empty_output|think|thought|tool_call|tool_response|user|assistant|system)>)/giu,
    "< ",
  );
}

export function formatFimRepoContext(context?: FimRepoContext, plain = false): string {
  const separator = plain ? "File: " : "<|file_sep|>";
  const safeName = (name: string) => name.length > 0 && !/[\r\n/\\]/u.test(name) && neutralizeFimText(name) === name;
  if (!context || !safeName(context.activeFile)) return "";
  const repoHeader = plain ? "" : "<|repo_name|>workspace\n";
  const activeHeader = separator + context.activeFile + "\n";
  let sections = "";
  for (const { name, text } of context.files.slice(0, COMPLETION_CONTEXT_FILES)) {
    if (!safeName(name) || text.includes("<|")) continue;
    const header = separator + name + "\n";
    const room = COMPLETION_CONTEXT_CHARS - repoHeader.length - activeHeader.length - sections.length - header.length - 1;
    if (room <= 0) break;
    const snippet = neutralizeFimText(text).slice(0, room);
    if (snippet.trim()) sections += header + snippet + "\n";
  }
  return sections ? repoHeader + sections + activeHeader : "";
}

/**
 * Formats prefix and suffix into the model family's Fill-in-the-Middle prompt.
 * The templates follow each family's published tokenizer special tokens; verify a model's
 * own tokenizer configuration before relying on one.
 */
export function formatFimPrompt(
  prefix: string,
  suffix: string,
  format: FimModelFormat = "deepseek",
  context?: FimRepoContext,
): string {
  prefix = neutralizeFimText(prefix);
  suffix = neutralizeFimText(suffix);
  switch (format) {
    case "deepseek":
      return `${DEEPSEEK_FIM_BEGIN}${prefix}${DEEPSEEK_FIM_HOLE}${suffix}${DEEPSEEK_FIM_END}`;
    case "qwen":
      return `${formatFimRepoContext(context)}<|fim_prefix|>${prefix}<|fim_suffix|>${suffix}<|fim_middle|>`;
    case "starcoder":
      return `<fim_prefix>${prefix}<fim_suffix>${suffix}<fim_middle>`;
  }
}

/**
 * Checks if the cursor is positioned directly before a closing delimiter.
 */
export function detectTabToJump(suffix: string): {
  canJump: boolean;
  jumpChar: string;
  jumpDistance: number;
} {
  const firstChar = suffix.charAt(0);
  const closingChars = [")", "]", "}", '"', "'", "`", ";", ">"];
  if (firstChar && closingChars.includes(firstChar)) {
    return { canJump: true, jumpChar: firstChar, jumpDistance: 1 };
  }
  return { canJump: false, jumpChar: "", jumpDistance: 0 };
}

/** Tokens that end a fill-in-the-middle answer of each family (sent as `stop`). */
export function fimStopTokens(format: FimModelFormat): string[] {
  switch (format) {
    case "deepseek":
      return [DEEPSEEK_FIM_BEGIN, DEEPSEEK_FIM_HOLE, DEEPSEEK_FIM_END, `<${FULLWIDTH_BAR}end${LOWER_EIGHTH}of${LOWER_EIGHTH}sentence${FULLWIDTH_BAR}>`];
    case "qwen":
      return ["<|endoftext|>", "<|fim_prefix|>", "<|fim_suffix|>", "<|fim_middle|>", "<|file_sep|>", "<|im_end|>"];
    case "starcoder":
      return ["<|endoftext|>", "<fim_prefix>", "<fim_suffix>", "<fim_middle>", "<file_sep>"];
  }
}

export interface FimModelIdentity {
  readonly repository?: string | null;
  readonly path?: string | null;
}

/** Strip the local library folder slug (`library/<folderId>/`) before family detection so folder names never override unrelated models. */
function stripLibraryFolderPrefix(modelId: string): string {
  return modelId.replace(/^library\/[^/]+\//iu, "");
}

function detectFimFormatFromName(name: string): FimModelFormat | null {
  const id = name.toLowerCase();
  if (isWispModelId(id) || isNonianModelId(id) || /qwen[^/]*coder/u.test(id)) return "qwen";
  if (/deepseek[^/]*coder/u.test(id)) return "deepseek";
  if (/starcoder/u.test(id)) return "starcoder";
  return null;
}

/** The FIM family of a model id (specs/inline-tab-completion.md, "Automatic"), or null. */
export function detectFimFormat(modelId: string, modelMeta?: FimModelIdentity | null): FimModelFormat | null {
  if (isNonianScaleEngineModel({ id: modelId, repository: modelMeta?.repository, path: modelMeta?.path })) {
    return "qwen";
  }
  const stripped = stripLibraryFolderPrefix(modelId);
  const direct = detectFimFormatFromName(stripped);
  if (direct) return direct;
  if (modelMeta?.repository) {
    const fromRepo = detectFimFormatFromName(modelMeta.repository);
    if (fromRepo) return fromRepo;
  }
  if (modelMeta?.path && (stripped === "_root" || stripped.length === 0)) {
    const basename = modelMeta.path.replace(/[/\\]+$/u, "").split(/[/\\]/u).at(-1) ?? "";
    if (basename) return detectFimFormatFromName(basename);
  }
  return null;
}

/** The marker the chat path puts at the cursor. */
export const CHAT_COMPLETION_CURSOR = "<|cursor|>";

/** The fixed instruction of the chat path (specs/inline-tab-completion.md, "Chat path"). */
export function buildChatCompletionPrompt(input: {
  fileName: string;
  languageId: string;
  prefix: string;
  suffix: string;
  multiline: boolean;
  maxLines: number;
}): string {
  return [
    `You are a code completion engine. Complete the code at ${CHAT_COMPLETION_CURSOR} in the file below.`,
    `Reply with only the text to insert at ${CHAT_COMPLETION_CURSOR}: no explanations, no Markdown code fences, and do not repeat text that is already before or after the cursor.`,
    input.multiline ? `Complete at most ${input.maxLines} lines.` : "Complete the current line only.",
    `File: ${input.fileName} (${input.languageId})`,
    "<file>",
    `${input.prefix}${CHAT_COMPLETION_CURSOR}${input.suffix}`,
    "</file>",
  ].join("\n");
}

export interface CompletionShapeContext {
  prefix: string;
  suffix: string;
  /** Two spaces, four spaces or a tab. */
  indentUnit: string;
  multiline: boolean;
  maxLines: number;
}

function indentWidth(text: string, unitWidth: number): number {
  let width = 0;
  for (const character of text) {
    if (character === " ") width += 1;
    else if (character === "\t") width += unitWidth;
    else break;
  }
  return width;
}

function leadingWhitespace(line: string): string {
  return /^[ \t]*/u.exec(line)?.[0] ?? "";
}

function indentOf(width: number, unit: string): string {
  if (unit !== "\t") return " ".repeat(width);
  const unitWidth = 4;
  return "\t".repeat(Math.floor(width / unitWidth)) + " ".repeat(width % unitWidth);
}

/**
 * Turns a model's raw answer into the ghost text to show (specs/inline-tab-completion.md,
 * "Shaping the suggestion"). Pure; "" means no suggestion.
 */
export function shapeCompletion(raw: string, context: CompletionShapeContext): string {
  let text = raw.replace(/\r\n?/gu, "\n");
  // 1. A surrounding code fence, and an echo of the cursor line's text before the cursor.
  const fenced = /^\s*```[\w+-]*[ \t]*\n([\s\S]*?)\n?[ \t]*```\s*$/u.exec(text);
  if (fenced) text = fenced[1] ?? "";
  else if (/^\s*```[\w+-]*[ \t]*\n/u.test(text)) text = text.replace(/^\s*```[\w+-]*[ \t]*\n/u, "");
  const linePrefix = context.prefix.slice(context.prefix.lastIndexOf("\n") + 1);
  if (linePrefix.trim().length > 0) {
    if (text.startsWith(linePrefix)) text = text.slice(linePrefix.length);
    else if (text.trimStart().startsWith(linePrefix.trimStart())) text = text.trimStart().slice(linePrefix.trimStart().length);
  }
  // 2. Where the suggestion starts repeating the text after the cursor.
  const suffixLine = context.suffix.split("\n", 1)[0] ?? "";
  const nextLines = context.suffix.split("\n").slice(suffixLine.trim() ? 0 : 1);
  const nextCode = nextLines.find((line) => line.trim().length >= 3)?.trim();
  let lines = text.split("\n");
  if (nextCode) {
    const repeat = lines.findIndex((line, index) => index > 0 && line.trim() === nextCode);
    if (repeat > 0) lines = lines.slice(0, repeat);
  }
  text = lines.join("\n");
  const maxOverlap = Math.min(text.length, context.suffix.length, 200);
  for (let length = maxOverlap; length >= 1; length -= 1) {
    const head = context.suffix.slice(0, length);
    if (head.trim().length > 0 && text.endsWith(head)) {
      text = text.slice(0, text.length - length);
      break;
    }
  }
  // 3. Indentation of continuation lines: the file's unit, re-based under the cursor's line.
  const unitWidth = context.indentUnit === "\t" ? 4 : Math.max(1, context.indentUnit.length);
  const cursorIndent = indentWidth(linePrefix, unitWidth);
  lines = text.split("\n");
  const continuation = lines.slice(1).filter((line) => line.trim().length > 0);
  const minIndent = continuation.length > 0 ? Math.min(...continuation.map((line) => indentWidth(line, unitWidth))) : 0;
  const rebase = continuation.length > 0 && minIndent === 0 && cursorIndent > 0 ? cursorIndent : 0;
  lines = lines.map((line, index) => {
    if (index === 0 || line.trim().length === 0) return index === 0 ? line : "";
    const width = indentWidth(line, unitWidth) + rebase;
    return indentOf(width, context.indentUnit) + line.slice(leadingWhitespace(line).length);
  });
  // 4. Line limit, the end of the enclosing block, trailing blank lines.
  const limit = context.multiline ? Math.max(1, context.maxLines) : 1;
  const kept: string[] = [];
  for (const [index, line] of lines.entries()) {
    if (kept.length >= limit) break;
    if (index > 0 && line.trim().length > 0 && indentWidth(line, unitWidth) < cursorIndent) break;
    kept.push(line);
  }
  while (kept.length > 1 && kept[kept.length - 1]!.trim().length === 0) kept.pop();
  const shaped = kept.join("\n").replace(/[ \t]+$/u, "");
  return shaped.trim().length === 0 ? "" : shaped;
}
