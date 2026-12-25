import type { AssistantTextRow, ToolCallRow, UserInputRow } from "@orvlet/shared/orvlet-protocol-v4";
import type { ChatSearchResultHighlightRequest } from "@/v4/legacyChatViewTypes.js";
import type { ConversationTurnRenderUnit } from "@/v4/conversationTurnRenderUnits.js";
import { projectAssistantCodeComments } from "@/lib/assistantCodeComment.js";
import { projectToolCallNodeForDisplay } from "@/ToolCallBlocks/secretMasking.js";
import { toolCallRowToLegacyNode } from "@/v4/toolCallRowAdapter.js";

export type ConversationFindRowKind = "userInput" | "assistantText" | "toolCall";

/**
 * Indexed text per tool call is bounded so a long transcript keeps its find cost bounded
 * (specs/runtime-and-ui-performance.md, "Long-thread indexing"): the tool name plus arguments up to
 * TOOL_CALL_FIND_INPUT_MAX_CHARS, and the result and error text up to TOOL_CALL_FIND_OUTPUT_MAX_CHARS.
 */
export const TOOL_CALL_FIND_INPUT_MAX_CHARS = 2_000;
export const TOOL_CALL_FIND_OUTPUT_MAX_CHARS = 4_000;
/** Mask complete fields, since even a reference at the end may conceal a value at the start. */
const TOOL_CALL_FIND_MASK_WINDOW_CHARS = 32_768;
const TOOL_CALL_FIND_INPUT_MAX_DEPTH = 6;
const TOOL_CALL_FIND_INPUT_MAX_VALUES = 200;

type ToolCallFindSource = Pick<ToolCallRow, "toolName" | "input" | "inputText"> &
  Partial<Pick<ToolCallRow, "toolCallId" | "status" | "output" | "error">>;

/** One shared budget across all branches, including nested arrays. */
function boundedInput(
  value: unknown,
  depth: number,
  budget: { remaining: number; chars: number; incomplete: boolean },
): unknown {
  if (typeof value === "string") {
    if (value.length > budget.chars) {
      budget.incomplete = true;
      return undefined;
    }
    budget.chars -= value.length;
    return value;
  }
  if (typeof value !== "object" || value === null) return value;
  if (depth >= TOOL_CALL_FIND_INPUT_MAX_DEPTH) {
    budget.incomplete = true;
    return undefined;
  }
  if (Array.isArray(value)) {
    const items = [];
    for (let i = 0; i < value.length && budget.remaining > 0; i++) {
      budget.remaining--;
      items.push(boundedInput(value[i], depth + 1, budget));
    }
    if (items.length < value.length) budget.incomplete = true;
    return items;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    budget.incomplete = true;
    return undefined;
  }
  const copy: Record<string, unknown> = Object.create(null);
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (budget.remaining <= 0 || key.length > budget.chars) {
      budget.incomplete = true;
      break;
    }
    budget.remaining--;
    budget.chars -= key.length;
    copy[key] = boundedInput((value as Record<string, unknown>)[key], depth + 1, budget);
  }
  return copy;
}

/** String and number leaves in card order; inline media (data URLs) is never text the user reads. */
function collectInputText(value: unknown, parts: string[], depth = 0): void {
  if (parts.length >= TOOL_CALL_FIND_INPUT_MAX_VALUES) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed && !/^data:[a-z]+\/[\w.+-]+;base64,/iu.test(trimmed)) parts.push(trimmed);
    return;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    parts.push(String(value));
    return;
  }
  if (typeof value !== "object" || value === null || depth >= TOOL_CALL_FIND_INPUT_MAX_DEPTH) return;
  const children = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
  for (const child of children) collectInputText(child, parts, depth + 1);
}

function cut(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

const toolCallFindTextCache = new WeakMap<object, string>();

export function hasToolCallFindText(row: ToolCallRow): boolean {
  return toolCallFindTextCache.has(row);
}

/**
 * The searchable text of a tool call: what its card displays from the loaded row. The tool name, the
 * argument values (the raw input text when the input is not an object), the result text and, for a
 * failed call, the error message. Secrets are masked by the card's own display projection before
 * anything is indexed, so a masked value never matches. Nothing is loaded: the full output behind
 * `output.truncated.ref`, the live output preview and display payloads (images, media) are not read.
 * Cached per row object, since rows are immutable.
 */
export function toolCallFindText(row: ToolCallFindSource): string {
  const cached = toolCallFindTextCache.get(row);
  if (cached !== undefined) return cached;
  const status = row.status ?? "success";
  const budget = {
    remaining: TOOL_CALL_FIND_INPUT_MAX_VALUES,
    chars: TOOL_CALL_FIND_MASK_WINDOW_CHARS,
    incomplete: false,
  };
  const input = boundedInput(row.input, 0, budget);
  // A skipped key could mask an otherwise innocuous value anywhere in this card.
  if (budget.incomplete || row.inputText.length > TOOL_CALL_FIND_MASK_WINDOW_CHARS ||
    (row.output?.text.length ?? 0) > TOOL_CALL_FIND_MASK_WINDOW_CHARS ||
    (row.error?.message.length ?? 0) > TOOL_CALL_FIND_MASK_WINDOW_CHARS) {
    toolCallFindTextCache.set(row, row.toolName);
    return row.toolName;
  }
  const boundedRow: ToolCallRow = {
    kind: "toolCall",
    rowId: 0,
    turnId: "",
    createdAt: 0,
    createdAtSeq: 0,
    toolCallId: row.toolCallId ?? "",
    toolName: row.toolName,
    status,
    inputText: row.inputText,
    ...(input !== undefined ? { input } : {}),
    ...(row.output ? { output: { text: row.output.text } } : {}),
    ...(row.error ? { error: { code: row.error.code, message: row.error.message } } : {}),
  } as ToolCallRow;
  const projected = projectToolCallNodeForDisplay(toolCallRowToLegacyNode(boundedRow)).node.toolCall;

  const inputParts: string[] = [];
  collectInputText(projected.input, inputParts);
  const outputText = typeof projected.output === "string" ? projected.output.trim() : "";
  const errorText = status === "error" && typeof projected.error === "string" ? projected.error.trim() : "";
  const resultParts = [outputText, errorText && errorText !== outputText ? errorText : ""].filter(Boolean);

  const text = [
    row.toolName,
    cut(inputParts.join("\n"), TOOL_CALL_FIND_INPUT_MAX_CHARS),
    cut(resultParts.join("\n"), TOOL_CALL_FIND_OUTPUT_MAX_CHARS),
  ]
    .filter(Boolean)
    .join("\n");
  toolCallFindTextCache.set(row, text);
  return text;
}

export interface ConversationFindMatch {
  globalIndex: number;
  unitIndex: number;
  rowId: number;
  rowKind: ConversationFindRowKind;
  rowMatchIndex: number;
  start: number;
  end: number;
  sourceText: string;
  /** The tool call a toolCall match belongs to; used to find its card and to reveal it. */
  toolCallId?: string;
}

export interface ConversationFindIndex {
  query: string;
  matches: ConversationFindMatch[];
  firstMatchByRow: ReadonlyMap<string, number>;
  matchCount: number;
  loadedRowCount: number;
}

export function serializeFindMatchKey(key: ConversationFindMatchKey): string {
  return `${key.rowId}:${key.rowKind}:${key.rowMatchIndex}`;
}

export interface ConversationFindMatchKey {
  rowId: number;
  rowKind: ConversationFindRowKind;
  rowMatchIndex: number;
}

interface ConversationFindTarget {
  unitIndex: number;
  rowId: number;
  rowKind: ConversationFindRowKind;
  text: string;
  toolCallId?: string;
}

/**
 * Straight and curly quotes match each other ("don't" finds "don’t"). Every replacement is one UTF-16
 * unit for one unit, so match offsets in the folded text are offsets in the original.
 */
export function foldTypographicQuotes(text: string): string {
  return text.replace(/[\u2018\u2019\u201A\u201B\u2032]/gu, "'").replace(/[\u201C\u201D\u201E\u201F\u2033]/gu, '"');
}

function normalizeConversationFindQuery(query: string): string {
  return foldTypographicQuotes(query.trim()).toLocaleLowerCase();
}

function addTargetsForUnit(
  targets: ConversationFindTarget[],
  unit: ConversationTurnRenderUnit,
  unitIndex: number,
  projectCodeComments: boolean,
) {
  const latestAssistantState = unit.latestAssistantTextRow?.state;
  const projectUnitCodeComments =
    projectCodeComments &&
    (unit.isRunning ||
      latestAssistantState === "complete" ||
      latestAssistantState === "interrupted");
  const firstTargetIndex = targets.length;
  for (const row of unit.visibleUserInputs) {
    targets.push(createTarget(unitIndex, row));
  }
  for (const row of unit.assistantTextRows) {
    targets.push({
      ...createTarget(unitIndex, row),
      text: projectUnitCodeComments
        ? projectAssistantCodeComments(row.text, {
            streaming: row.state === "streaming",
          }).visibleText
        : row.text,
    });
  }
  // Tool calls: their name, arguments and result as the card shows them (masked, bounded). Matches follow
  // the turn's row order, so stepping through a turn moves top to bottom.
  const toolTargets: ConversationFindTarget[] = [];
  const orderByRowId = new Map<number, number>();
  unit.renderRows.forEach((row, order) => {
    orderByRowId.set(row.rowId, order);
    if (row.kind === "toolCall") {
      toolTargets.push({
        unitIndex,
        rowId: row.rowId,
        rowKind: "toolCall",
        text: toolCallFindText(row),
        toolCallId: row.toolCallId,
      });
    }
  });
  if (toolTargets.length === 0) return;
  const unitTargets = targets.splice(firstTargetIndex).concat(toolTargets);
  const orderOf = (target: ConversationFindTarget) => orderByRowId.get(target.rowId) ?? Number.MAX_SAFE_INTEGER;
  unitTargets.sort((left, right) => orderOf(left) - orderOf(right));
  targets.push(...unitTargets);
}

function createTarget(
  unitIndex: number,
  row: UserInputRow | AssistantTextRow,
): ConversationFindTarget {
  return {
    unitIndex,
    rowId: row.rowId,
    rowKind: row.kind,
    text: row.text,
  };
}

export function buildConversationFindIndex(
  units: readonly ConversationTurnRenderUnit[],
  query: string,
  options: { projectAssistantCodeComments?: boolean } = {},
): ConversationFindIndex {
  const normalizedQuery = normalizeConversationFindQuery(query);
  if (!normalizedQuery) {
    let loadedRowCount = 0;
    for (const unit of units) {
      loadedRowCount += unit.visibleUserInputs.length + unit.assistantTextRows.length;
      for (const row of unit.renderRows) if (row.kind === "toolCall") loadedRowCount++;
    }
    return { query: normalizedQuery, matches: [], firstMatchByRow: new Map(), matchCount: 0, loadedRowCount };
  }
  const targets: ConversationFindTarget[] = [];
  units.forEach((unit, unitIndex) =>
    addTargetsForUnit(targets, unit, unitIndex, options.projectAssistantCodeComments === true),
  );

  const matches: ConversationFindMatch[] = [];
  const firstMatchByRow = new Map<string, number>();
  for (const target of targets) {
    const normalizedText = foldTypographicQuotes(target.text).toLocaleLowerCase();
    let searchStart = 0;
    let rowMatchIndex = 0;
    while (searchStart < normalizedText.length) {
      const matchIndex = normalizedText.indexOf(normalizedQuery, searchStart);
      if (matchIndex === -1) {
        break;
      }
      const globalIndex = matches.length;
      matches.push({
        globalIndex,
        unitIndex: target.unitIndex,
        rowId: target.rowId,
        rowKind: target.rowKind,
        rowMatchIndex,
        start: matchIndex,
        end: matchIndex + normalizedQuery.length,
        sourceText: target.text,
        ...(target.toolCallId ? { toolCallId: target.toolCallId } : {}),
      });
      if (rowMatchIndex === 0) firstMatchByRow.set(serializeFindMatchKey(matches[globalIndex]!), globalIndex);
      rowMatchIndex += 1;
      searchStart = matchIndex + normalizedQuery.length;
    }
  }

  return {
    query: normalizedQuery,
    matches,
    firstMatchByRow,
    matchCount: matches.length,
    loadedRowCount: targets.length,
  };
}

export function getConversationFindMatchKey(
  match: ConversationFindMatch | null | undefined,
): ConversationFindMatchKey | null {
  if (!match) {
    return null;
  }
  return {
    rowId: match.rowId,
    rowKind: match.rowKind,
    rowMatchIndex: match.rowMatchIndex,
  };
}

export function findConversationMatchIndexByKey(
  index: ConversationFindIndex,
  key: ConversationFindMatchKey | null | undefined,
): number {
  if (!key) {
    return -1;
  }
  // Occurrences of one row are contiguous. A long log needs only one lookup entry per row.
  const first = index.firstMatchByRow.get(serializeFindMatchKey({ ...key, rowMatchIndex: 0 }));
  if (first === undefined || key.rowMatchIndex < 0) return -1;
  const offset = first + key.rowMatchIndex;
  const candidate = index.matches[offset];
  return candidate?.rowId === key.rowId && candidate.rowKind === key.rowKind ? offset : -1;
}

export function resolveConversationFindActiveIndex(
  index: ConversationFindIndex,
  preferredIndex: number,
): number {
  if (index.matchCount === 0) {
    return -1;
  }
  if (preferredIndex >= 0 && preferredIndex < index.matchCount) {
    return preferredIndex;
  }
  return 0;
}

function normalizeSearchResultProbeText(text: string): string {
  return text
    .replace(/^\.{3}/, "")
    .replace(/\.{3}$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function includesProbe(sourceText: string, probe: string): boolean {
  const normalizedSource = foldTypographicQuotes(normalizeSearchResultProbeText(sourceText)).toLocaleLowerCase();
  const normalizedProbe = foldTypographicQuotes(normalizeSearchResultProbeText(probe)).toLocaleLowerCase();
  return normalizedProbe.length > 0 && normalizedSource.includes(normalizedProbe);
}

export function resolveSearchResultHighlightMatch(
  index: ConversationFindIndex,
  request: ChatSearchResultHighlightRequest,
): ConversationFindMatch | null {
  if (index.matchCount === 0) {
    return null;
  }

  const snippet = request.snippet?.trim();
  if (snippet) {
    const snippetMatch = index.matches.find((match) => includesProbe(match.sourceText, snippet));
    if (snippetMatch) {
      return snippetMatch;
    }
  }

  const preferredIndex = request.snippetIndex ?? 0;
  return index.matches[preferredIndex] ?? index.matches[0] ?? null;
}
