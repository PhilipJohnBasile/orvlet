// ============================================================
// AnswerCard Tool Handler (specs/intelligent-answers.md, "Constrained card generation")
// ============================================================
// A desktop agent shows a career, what-if, places, diagram, scene, board or form card by passing the
// record as this tool's input. The
// input schema is the card's own shape, so providers that constrain tool arguments to the schema
// (llama.cpp grammars, the Orvlet Engine's constrained tool calls) generate well-formed records.
// The tool call is the record: the desktop renders its input with the same strict parser as an
// `orvlet-ui` line. Nothing is sent, saved, scored or executed.

import type { JsonSchema, ModelMessageContent } from "@orvlet/contracts";
import {
  ANSWER_CARD_TOOL_DESCRIPTION,
  ANSWER_CARD_TOOL_INPUT_SCHEMA,
  ANSWER_CARD_TOOL_NAME,
  ANSWER_CARD_TOOL_TYPES,
  answerCardFromToolInput,
  answerCardPatchFromToolInput,
} from "@orvlet/shared/answer-card-tool";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { careerSuggestionSchema, quoteFound } from "@orvlet/shared/career-evidence";
import { applyAnswerCardPatch, parseAnswerCardPatch } from "@orvlet/shared/answer-cards/revision";
import { whatIfComponentSchema } from "@orvlet/shared/answer-cards/whatif-model";
import { toolComponentSchema } from "@orvlet/shared/answer-cards/tool-model";
import type { ToolEntry, ToolHandler } from "../types.js";
import { answerCardReferenceIssue } from "./answer-card-references.js";

const ANSWER_CARD_TIMEOUT_MS = 5_000;
const ANSWER_CARD_MODEL_BYTES = 1_000;
const ANSWER_CARD_ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u;
const ANSWER_CARD_TITLE_MAX_CHARS = 120;

const ANSWER_CARD_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["status", "type", "id"],
  properties: { status: { const: "shown" }, type: { type: "string" }, id: { type: "string" } },
} as const;

interface AnswerCardOutput {
  status: "shown";
  type: string;
  id: string;
}

const ids = (value: unknown): string[] =>
  Array.isArray(value) ? value.flatMap((item) => (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string" ? [(item as { id: string }).id] : [])) : [];

/**
 * The first evidence entry naming a criterion or source the card does not list, stated with the ids
 * it could have named; the commonest small-model mistake is a file path where a source id belongs.
 */
function careerReferenceIssue(listing: unknown, sources: unknown, evidence: unknown): string | null {
  const criteria = ids((listing as { criteria?: unknown } | null)?.criteria);
  const sourceIds = ids(sources);
  if (!Array.isArray(evidence)) return null;
  for (const [index, entry] of evidence.entries()) {
    const { criterion, source } = (entry ?? {}) as { criterion?: unknown; source?: unknown };
    if (typeof criterion === "string" && !criteria.includes(criterion))
      return `evidence.${index}.criterion is ${JSON.stringify(criterion)}, which is not a listed criterion id (${criteria.join(", ") || "none listed"}).`;
    if (typeof source === "string" && !sourceIds.includes(source))
      return `evidence.${index}.source is ${JSON.stringify(source)}, which is not a source id (${sourceIds.join(", ") || "no sources listed"}); name a source by its id, not its path.`;
  }
  return null;
}

const ANSWER_CARD_SOURCE_MAX_BYTES = 1024 * 1024;
/** Field errors a refusal names at once; the model fixes these, and any others on its next call. */
const ANSWER_CARD_MAX_ISSUES = 4;

/**
 * The renderer's own what-if rules (the shared Zod schema the desktop parses `whatif` records with):
 * ranges and defaults, select options, unique ids, expression names and limits, bounded steps, the
 * linked presets, categories, notes and figure. Null when the card would render.
 */
function schemaIssues(schema: typeof whatIfComponentSchema | typeof toolComponentSchema, card: Record<string, unknown>): string | null {
  const parsed = schema.safeParse(card);
  if (parsed.success) return null;
  const issues = parsed.error.issues.slice(0, ANSWER_CARD_MAX_ISSUES).map((issue) => {
    const path = issue.path.map(String).join(".");
    return `${path ? `${path}: ` : ""}${issue.message.replace(/\.$/u, "")}`;
  });
  const more = parsed.error.issues.length - issues.length;
  return `${issues.join("; ")}${more > 0 ? ` (and ${more} more)` : ""}.`;
}

/** The text of a cited source when it is a readable file inside the project, otherwise null. */
async function projectSourceText(workspaceRoot: string | undefined, path: string): Promise<string | null> {
  if (!workspaceRoot || !path || isAbsolute(path)) return null;
  try {
    const root = await realpath(workspaceRoot);
    const file = await realpath(resolve(root, path));
    const inside = relative(root, file);
    if (!inside || inside.startsWith("..") || isAbsolute(inside)) return null;
    if ((await stat(file)).size > ANSWER_CARD_SOURCE_MAX_BYTES) return null;
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * The first evidence quote that does not appear in the project file its source cites (whitespace-
 * folded and case-insensitive, as the career workspace verifies it). Sources that are not readable
 * project files are not checked here; the workspace reports them when the card is reviewed.
 */
async function careerQuoteIssue(workspaceRoot: string | undefined, sources: unknown, evidence: unknown): Promise<string | null> {
  if (!Array.isArray(sources) || !Array.isArray(evidence)) return null;
  const paths = new Map<string, string>();
  for (const source of sources as Array<{ id?: unknown; path?: unknown }>)
    if (typeof source?.id === "string" && typeof source.path === "string") paths.set(source.id, source.path);
  const texts = new Map<string, string | null>();
  for (const [index, entry] of (evidence as Array<{ source?: unknown; quote?: unknown }>).entries()) {
    const path = typeof entry?.source === "string" ? paths.get(entry.source) : undefined;
    if (path === undefined || typeof entry.quote !== "string") continue;
    if (!texts.has(path)) texts.set(path, await projectSourceText(workspaceRoot, path));
    const text = texts.get(path);
    if (text !== null && text !== undefined && !quoteFound(text, entry.quote))
      return `evidence.${index}.quote does not appear in ${path}; copy the words exactly as they are written in that file, or list the fact under missing.`;
  }
  return null;
}

/**
 * Checks what the schema cannot express and the shared card rules can: the card id, the title; for a
 * career card, that evidence names listed criteria and sources and that each quote appears in the
 * project file its source cites; and for a whatif card, every rule the renderer's parser applies. A refusal is the model's to fix
 * (it sees the error and may call again); nothing is reshaped or filled in.
 */
/**
 * Cards this process showed through the tool, by session and card id (newest 64 per session), so a patch to one of them
 * is checked against the card itself and a path that does not exist is refused here with the model-visible error instead
 * of being reported as shown (row 1948). A card from another process (after a resume) or from an orvlet-ui fence is
 * unknown here; its patch is checked for shape only and the renderer refuses it with the field path.
 */
const SHOWN_CARDS_PER_SESSION = 64;
const shownCards = new Map<string, Map<string, Record<string, unknown>>>();
function rememberCard(sessionId: string | undefined, card: Record<string, unknown>): void {
  if (!sessionId || typeof card.id !== "string") return;
  const cards = shownCards.get(sessionId) ?? new Map<string, Record<string, unknown>>();
  cards.delete(card.id);
  cards.set(card.id, structuredClone(card));
  while (cards.size > SHOWN_CARDS_PER_SESSION) cards.delete(cards.keys().next().value as string);
  shownCards.set(sessionId, cards);
}
/** Test hook: forget what the tool showed. */
export function forgetShownAnswerCards(): void {
  shownCards.clear();
}

const answerCardHandler: ToolHandler = async (input, context) => {
  const rawPatch = answerCardPatchFromToolInput(input);
  if (rawPatch !== null) {
    // The earlier cards live in the renderer; here only the patch's shape can be checked. The renderer
    // applies it and refuses with the field path when it does not fit (specs/intelligent-answers.md).
    const parsed = parseAnswerCardPatch(rawPatch);
    if (!parsed.ok) throw new Error(`The patch was not applied: ${parsed.path}: ${parsed.message}. Fix it and call AnswerCard again.`);
    const earlier = shownCards.get(context.sessionId ?? "")?.get(parsed.patch.card);
    if (earlier) {
      const applied = applyAnswerCardPatch(earlier, parsed.patch);
      if (!applied.ok) throw new Error(`The patch was not applied: ${applied.path}: ${applied.message}. Fix it and call AnswerCard again.`);
      rememberCard(context.sessionId, applied.card);
    }
    return { status: "shown", type: "patch", id: parsed.patch.card } satisfies AnswerCardOutput;
  }
  const card = answerCardFromToolInput(input);
  if (!card)
    throw new Error(`AnswerCard takes {card} with a ${ANSWER_CARD_TOOL_TYPES.join(", ")} card; write other card types in an orvlet-ui fence.`);
  if (typeof card.id !== "string" || !ANSWER_CARD_ID.test(card.id))
    throw new Error("The card id starts with a letter, then letters, digits, _ or - (at most 64).");
  if (typeof card.title !== "string" || !card.title.trim() || card.title.trim().length > ANSWER_CARD_TITLE_MAX_CHARS)
    throw new Error("The card needs a title of 1-120 characters.");
  if (card.type === "career") {
    const { listing, sources, evidence, missing } = card;
    const referenceIssue = careerReferenceIssue(listing, sources, evidence);
    if (referenceIssue) throw new Error(`The career card was not shown: ${referenceIssue} Fix it and call AnswerCard again.`);
    const parsed = careerSuggestionSchema.safeParse({
      listing,
      ...(sources === undefined ? {} : { sources }),
      evidence,
      ...(missing === undefined ? {} : { missing }),
    });
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const path = issue?.path.map(String).join(".") ?? "";
      throw new Error(`The career card was not shown: ${path ? `${path}: ` : ""}${(issue?.message ?? "invalid card").replace(/\.$/u, "")}. Fix it and call AnswerCard again.`);
    }
    const quoteIssue = await careerQuoteIssue(context.workspaceRoot, sources, evidence);
    if (quoteIssue) throw new Error(`The career card was not shown: ${quoteIssue} Fix it and call AnswerCard again.`);
  }
  const referenceIssue = answerCardReferenceIssue(card);
  if (referenceIssue) throw new Error(`The ${String(card.type)} card was not shown: ${referenceIssue} Fix it and call AnswerCard again.`);
  if (card.type === "whatif") {
    const issue = schemaIssues(whatIfComponentSchema, card);
    if (issue) throw new Error(`The whatif card was not shown: ${issue} Fix it and call AnswerCard again.`);
  }
  // A tool card (specs/answer-tools.md) is checked with every rule the renderer's parser applies.
  if (card.type === "tool") {
    const issue = schemaIssues(toolComponentSchema, card);
    if (issue) throw new Error(`The tool card was not shown: ${issue} Fix it and call AnswerCard again.`);
  }
  rememberCard(context.sessionId, card as Record<string, unknown>);
  return { status: "shown", type: String(card.type), id: card.id } satisfies AnswerCardOutput;
};

export function formatAnswerCardModelContent(output: unknown): ModelMessageContent {
  const shown = output as Partial<AnswerCardOutput> | null;
  if (!shown || shown.status !== "shown") return "AnswerCard returned an invalid result.";
  if (shown.type === "patch") return `The card "${String(shown.id)}" is revised in your answer. Do not repeat it; continue your answer in prose.`;
  return `The ${String(shown.type)} card "${String(shown.id)}" is shown in your answer. Do not repeat it in a fence; continue your answer in prose.`;
}

export const answerCardToolEntry: ToolEntry = {
  capability: "Show a career, what-if, places, diagram, scene, board, form or tool card in the answer with its format checked",
  metadata: {
    name: ANSWER_CARD_TOOL_NAME,
    description: ANSWER_CARD_TOOL_DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: ANSWER_CARD_TIMEOUT_MS,
    maxOutputBytes: ANSWER_CARD_MODEL_BYTES,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: answerCardHandler,
  formatModelContent: formatAnswerCardModelContent,
  inputSchema: ANSWER_CARD_TOOL_INPUT_SCHEMA as unknown as JsonSchema,
  outputSchema: ANSWER_CARD_OUTPUT_SCHEMA as unknown as JsonSchema,
  permission: {
    permission: "read",
    reason: "AnswerCard only shows a card in this task's own answer; it sends, saves and runs nothing",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: ANSWER_CARD_MODEL_BYTES,
    maxModelBytes: ANSWER_CARD_MODEL_BYTES,
    strategy: "truncate",
    preview: { maxBytes: ANSWER_CARD_MODEL_BYTES, direction: "head" },
  },
  timeout: {
    kind: "timed",
    defaultMs: ANSWER_CARD_TIMEOUT_MS,
    maxMs: ANSWER_CARD_TIMEOUT_MS,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "AnswerCard was cancelled",
  },
  trace: {
    required: true,
    propagateToAdapters: false,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
