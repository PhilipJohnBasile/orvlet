// Scores real-model answers against the qualification corpus (specs/intelligent-answers.md,
// "Real-model qualification"). Pure: no I/O, network or React. It reuses the production parser,
// arithmetic, chart subset and code-block language rules so a passing answer is exactly one the
// renderer shows without a fallback, and a plain answer is one it shows without any visual.
// Imports stay relative and alias-free: the protocol-agent runner loads this file outside the UI.
import { isChartLanguage, parseChartSpec, toNumber } from "./chartSpec.js";
import { shouldRenderMermaidCodeBlock } from "../lib/mermaidLanguage.js";
import {
  answerInputValues,
  evaluateAnswerExpression,
  parseInteractiveAnswer,
  type AnswerComponent,
  type CalculatorComponent,
} from "./interactiveAnswer.js";
import {
  answerFieldNumbers,
  answerOptionLabel,
  snapRangeValue,
  type FormField,
  type FormValue,
} from "./interactiveAnswerFormModel.js";
import { simulateWhatIf, whatIfValues, WHATIF_STEP_NAME, type WhatIfComponent } from "./interactiveAnswerWhatIfModel.js";
import { gradeLinkedWhatIf } from "./interactiveAnswerLinkedQualification.js";
import { gradeKindShape } from "./interactiveAnswerKindsQualification.js";
import { gradeToolShape } from "./interactiveAnswerToolsQualification.js";
import { isRepairableAnswerLanguage, repairJsonFencedAnswer } from "./interactiveAnswerRepair.js";
import {
  ALL_ANSWER_TYPES,
  INTERACTIVE_ANSWER_QUALIFICATION_CASES,
  INTERACTIVE_ANSWER_QUALIFICATION_VERSION,
  type NativeAnswerType,
  type QualificationCase,
  type QualificationCheck,
  type QualificationLane,
} from "./interactiveAnswerQualificationCorpus.js";

export * from "./interactiveAnswerQualificationCorpus.js";

export const QUALIFICATION_MIN_PROSE_WORDS = 5;
const NATIVE_LANGUAGE = "orvlet-ui";
// The code block's HTML widget languages (htmlWidget.ts, which this file cannot import because of its
// "@/" alias); a UI test keeps the two in agreement.
const WIDGET_LANGUAGES = new Set(["html-widget", "widget"]);
const COMPONENT_RECORD = new RegExp(`"type"\\s*:\\s*"(?:${ALL_ANSWER_TYPES.join("|")})"`, "u");

export interface FencedBlock {
  /** First word of the info string, lowercased, as the code renderer selects it. */
  language: string;
  body: string;
  closed: boolean;
}

/**
 * CommonMark fences as the Markdown renderer sees them: three or more backticks or tildes with at
 * most three spaces of indentation, closed by the same character at least as long.
 */
export function extractFencedBlocks(markdown: string): { blocks: FencedBlock[]; outside: string } {
  const { blocks, outside } = scanFences(markdown);
  return { blocks, outside: outside.map((line) => line.text).join("\n") };
}

interface OutsideLine {
  /** Line number in the row, so only lines that are adjacent in the text count as adjacent. */
  index: number;
  text: string;
}

function scanFences(markdown: string): { blocks: FencedBlock[]; outside: OutsideLine[] } {
  const blocks: FencedBlock[] = [];
  const outside: OutsideLine[] = [];
  let open: { marker: string; indent: number; language: string; body: string[] } | null = null;
  for (const [index, line] of markdown.split(/\r?\n/u).entries()) {
    if (open) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(line);
      if (close && close[1]![0] === open.marker[0] && close[1]!.length >= open.marker.length) {
        blocks.push({ language: open.language, body: open.body.join("\n"), closed: true });
        open = null;
      } else {
        open.body.push(line.replace(new RegExp(`^ {0,${open.indent}}`, "u"), ""));
      }
      continue;
    }
    const start = /^( {0,3})(`{3,}|~{3,})(.*)$/u.exec(line);
    if (start && !(start[2]![0] === "`" && start[3]!.includes("`"))) {
      const language = start[3]!.trim().split(/\s+/u)[0]?.toLowerCase() ?? "";
      open = { marker: start[2]!, indent: start[1]!.length, language, body: [] };
      continue;
    }
    outside.push({ index, text: line });
  }
  if (open) blocks.push({ language: open.language, body: open.body.join("\n"), closed: false });
  return { blocks, outside };
}

/**
 * True when the assistant code block renderer draws this block as a chart, a diagram or an HTML
 * widget instead of showing it as code (code-block.tsx): chart and widget languages, Mermaid by
 * language, and Mermaid it detects in unlabelled or text blocks.
 */
export function isRenderedVisualBlock(block: Pick<FencedBlock, "language" | "body">): boolean {
  const language = block.language.toLowerCase();
  return isChartLanguage(language) || WIDGET_LANGUAGES.has(language) || shouldRenderMermaidCodeBlock(language, block.body);
}

/** GFM table cells of one line, split on unescaped pipes, or null when the line has no pipe. */
function tableCells(line: string): string[] | null {
  let text = line.trim();
  if (!/(?<!\\)\|/u.test(text)) return null;
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|") && !text.endsWith("\\|")) text = text.slice(0, -1);
  return text.split(/(?<!\\)\|/u).map((cell) => cell.trim());
}

/** A table line as a block quote holds it, or null when it is indented as code. */
function tableLine(line: string): string | null {
  const text = line.replace(/^ {0,3}(?:> ?)+/u, "");
  return text.startsWith("    ") || text.startsWith("\t") ? null : text;
}

/**
 * GFM tables among lines outside fences: a header row followed on the next line by a delimiter row
 * of `---`, `:--`, `--:` or `:-:` cells, both with pipes and the same number of cells, at most three
 * spaces of indentation, also inside a block quote. The table's body runs to the next blank line.
 */
function countMarkdownTables(lines: readonly OutsideLine[]): number {
  let tables = 0;
  for (let at = 0; at + 1 < lines.length; at++) {
    const header = tableLine(lines[at]!.text);
    const delimiter = tableLine(lines[at + 1]!.text);
    if (header === null || delimiter === null || lines[at + 1]!.index !== lines[at]!.index + 1) continue;
    const headerCells = tableCells(header);
    const delimiterCells = tableCells(delimiter);
    if (!headerCells || !delimiterCells?.every((cell) => /^:?-+:?$/u.test(cell))) continue;
    if (headerCells.length !== delimiterCells.length) continue;
    tables++;
    at += 1;
    while (at + 1 < lines.length && lines[at + 1]!.index === lines[at]!.index + 1 && lines[at + 1]!.text.trim()) at++;
  }
  return tables;
}

/** True once a row's text holds at least one complete card, as a streaming renderer would show it. */
export function hasCompleteNativeCard(rowText: string): boolean {
  return extractFencedBlocks(rowText).blocks.some(
    (block) =>
      (block.language === NATIVE_LANGUAGE && parseInteractiveAnswer(block.body, !block.closed).components.length > 0) ||
      (block.closed && isRepairableAnswerLanguage(block.language) && repairJsonFencedAnswer(block.body) !== null),
  );
}

export interface QualificationScore {
  caseId: string;
  lane: QualificationLane;
  passed: boolean;
  /** Accepted card types, in answer order. */
  types: NativeAnswerType[];
  nativeBlocks: number;
  /** Native blocks written as a json fence and drawn as cards because every record parsed. */
  repairedJsonBlocks: number;
  unclosedNativeBlocks: number;
  /** Blocks the renderer draws as a chart, diagram or HTML widget. */
  otherVisualBlocks: number;
  /** GFM tables outside code blocks. */
  markdownTables: number;
  /** Component-looking records outside any orvlet-ui block. */
  misplacedRecords: number;
  parserErrors: string[];
  proseWords: number;
  reasons: string[];
}

function proseWordCount(text: string): number {
  return text.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu)?.length ?? 0;
}

function calculatorOutputs(component: CalculatorComponent, drafts: Record<string, string> = {}): Array<number | null> {
  const values = answerInputValues(component, drafts);
  return component.outputs.map((output) => (values ? evaluateAnswerExpression(output.expression, values) : null));
}

/** What-if outputs as numbers, evaluated exactly where the card evaluates them (the last row). */
function whatIfOutputs(component: WhatIfComponent, stored: Record<string, FormValue> = {}): Array<number | null> {
  const values = whatIfValues(component, stored);
  const simulation = simulateWhatIf(component, values);
  const last = simulation.rows.at(-1);
  const names = { ...answerFieldNumbers(component.inputs, values), ...last?.state, [WHATIF_STEP_NAME]: last?.step ?? 0 };
  return (component.outputs ?? []).map((output, index) =>
    simulation.outputs[index]?.available ? evaluateAnswerExpression(output.expression, names) : null,
  );
}

const sameNumber = (value: number, expected: number) => Math.abs(value - expected) <= 1e-9 * Math.max(1, Math.abs(expected));

/** A different valid number: halfway to the maximum, the maximum, halfway to the minimum or the minimum. */
function alternativeRangeValue(value: number, min: number, max: number, snap: (candidate: number) => number | null): number | null {
  for (const target of [max, min]) {
    for (const candidate of [(value + target) / 2, target]) {
      const snapped = snap(candidate);
      if (snapped !== null && !sameNumber(snapped, value)) return snapped;
    }
  }
  return null;
}

/** A different valid value for a what-if input: another number, the other toggle state or another option. */
function alternativeFieldValue(field: FormField, value: FormValue | undefined): FormValue | null {
  if (field.kind === "range")
    return typeof value === "number" ? alternativeRangeValue(value, field.min, field.max, (candidate) => snapRangeValue(field, candidate)) : null;
  if (field.kind === "toggle") return value !== true;
  if (field.kind === "select") return field.options.map(answerOptionLabel).find((label) => label !== value) ?? null;
  return null;
}

/** Each output's value at the defaults and, per input, after changing only that input. */
function outputSensitivity(component: AnswerComponent): { defaults: Array<number | null>; variants: Array<Array<number | null>> } | null {
  if (component.type === "calculator") {
    const variants = component.inputs.map((input) => {
      const changed = alternativeRangeValue(input.value, input.min, input.max, (candidate) => candidate);
      return changed === null ? [] : calculatorOutputs(component, { [input.id]: String(changed) });
    });
    return { defaults: calculatorOutputs(component), variants };
  }
  if (component.type === "whatif") {
    const defaults = whatIfValues(component);
    const variants = component.inputs.map((input) => {
      const changed = alternativeFieldValue(input, defaults[input.id]);
      return changed === null ? [] : whatIfOutputs(component, { ...defaults, [input.id]: changed });
    });
    return { defaults: whatIfOutputs(component), variants };
  }
  return null;
}

/** A cell's number: a numeric cell, or a text cell such as "$1,299" or "1.4 kg". */
function cellNumber(cell: unknown): number | null {
  if (typeof cell === "number") return cell;
  if (typeof cell !== "string") return null;
  const digits = cell.replace(/[^0-9.-]/gu, "");
  return /^-?\d+(?:\.\d+)?$/u.test(digits) ? Number(digits) : null;
}

/** Every expected number is matched by its own value (a multiset comparison). */
function holdsAll(values: ReadonlyArray<number | null>, expected: readonly number[]): boolean {
  const remaining = values.filter((value): value is number => value !== null);
  return expected.every((number) => {
    const index = remaining.findIndex((value) => sameNumber(value, number));
    if (index < 0) return false;
    remaining.splice(index, 1);
    return true;
  });
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
/** `name` as a whole word: "Go" matches "Go (Golang)" but not "Google". */
const wordPattern = (name: string) => new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRegExp(name)}(?:[^\\p{L}\\p{N}]|$)`, "iu");
const filled = (cell: unknown) => cell !== null && String(cell).trim() !== "";

/** Whether `name` has at least `points` entries in a comparison or a table (either orientation). */
function coversName(component: AnswerComponent, name: string, points: number): boolean {
  const word = wordPattern(name);
  if (component.type === "comparison")
    return component.options.some((option) => word.test(option.title) && option.items.length >= points);
  if (component.type !== "table") return false;
  const column = component.columns.findIndex((label) => word.test(label));
  if (column >= 0 && component.rows.filter((row) => filled(row[column])).length >= points) return true;
  return component.rows.some(
    (row) => row.some((cell) => typeof cell === "string" && word.test(cell)) && row.filter(filled).length - 1 >= points,
  );
}

function satisfiesCheck(component: AnswerComponent, check: QualificationCheck): boolean {
  switch (check.kind) {
    case "adjustableValue": {
      const sensitivity = outputSensitivity(component);
      if (!sensitivity) return false;
      return sensitivity.defaults.some((value, output) => {
        if (value === null || Math.abs(value - check.value) > check.tolerance) return false;
        const following = sensitivity.variants.filter((variant) => {
          const changed = variant[output];
          return changed !== undefined && changed !== null && !sameNumber(changed, value);
        });
        return following.length >= check.inputs;
      });
    }
    case "quizAnswer":
      return component.type === "quiz" && new RegExp(check.pattern, "iu").test(component.options[component.answer] ?? "");
    case "quizTopic":
      return (
        component.type === "quiz" &&
        new RegExp(check.pattern, "iu").test([component.question, ...component.options, component.explanation].join("\n"))
      );
    case "tableRows": {
      if (component.type !== "table" || component.rows.length < check.min) return false;
      const text = JSON.stringify(component.rows).toLowerCase();
      return (
        check.names.every((name) => text.includes(name.toLowerCase())) &&
        holdsAll(component.rows.flat().map(cellNumber), check.numbers ?? [])
      );
    }
    case "chartRows": {
      if (component.type !== "chart") return false;
      const chart = parseChartSpec(JSON.stringify(component.spec));
      if (!chart.ok || chart.spec.rows.length < check.min) return false;
      const expected = check.values;
      if (!expected) return true;
      const fields = new Set(chart.spec.rows.flatMap((row) => Object.keys(row)));
      return [...fields].some((field) => holdsAll(chart.spec.rows.map((row) => toNumber(row[field])), expected));
    }
    case "comparisonItems":
      return component.type === "comparison" && component.options.every((option) => option.items.length >= check.min);
    case "itemCount":
      return (component.type === "steps" || component.type === "metrics") && component.items.length >= check.min;
    case "covers":
      return check.names.every((name) => coversName(component, name, check.points));
    case "linkedWhatIf":
      return component.type === "whatif" && gradeLinkedWhatIf(component, check.scenario).length === 0;
    case "kindShape":
      return gradeKindShape(component, check.check).length === 0;
    case "toolShape":
      return gradeToolShape(component, check.check).length === 0;
  }
}

/**
 * Scores one case from the assistant rows the conversation persisted. Each row is parsed on its
 * own, as the timeline renders it, so a block split across rows cannot pass.
 */
export function scoreQualificationAnswer(testCase: QualificationCase, rows: readonly string[]): QualificationScore {
  const score: QualificationScore = {
    caseId: testCase.id,
    lane: testCase.lane,
    passed: false,
    types: [],
    nativeBlocks: 0,
    repairedJsonBlocks: 0,
    unclosedNativeBlocks: 0,
    otherVisualBlocks: 0,
    markdownTables: 0,
    misplacedRecords: 0,
    parserErrors: [],
    proseWords: 0,
    reasons: [],
  };
  const components: AnswerComponent[] = [];
  for (const row of rows) {
    const { blocks, outside } = scanFences(row);
    score.proseWords += proseWordCount(outside.map((line) => line.text).join("\n"));
    score.misplacedRecords += outside.filter((line) => COMPONENT_RECORD.test(line.text)).length;
    score.markdownTables += countMarkdownTables(outside);
    for (const block of blocks) {
      // A closed json fence whose records all parse strictly is drawn as cards (corpus version 7).
      const repaired = block.closed && isRepairableAnswerLanguage(block.language) ? repairJsonFencedAnswer(block.body) : null;
      if (block.language !== NATIVE_LANGUAGE && repaired === null) {
        if (isRenderedVisualBlock(block)) score.otherVisualBlocks++;
        score.misplacedRecords += block.body.split("\n").filter((line) => COMPONENT_RECORD.test(line)).length;
        continue;
      }
      score.nativeBlocks++;
      if (repaired !== null) score.repairedJsonBlocks++;
      if (!block.closed) score.unclosedNativeBlocks++;
      const parsed = parseInteractiveAnswer(repaired ?? block.body);
      components.push(...parsed.components);
      score.parserErrors.push(...parsed.errors);
    }
  }
  score.types = components.map((component) => component.type);
  const reasons = score.reasons;
  if (score.misplacedRecords > 0) reasons.push("Component records appear outside an orvlet-ui block.");
  if (testCase.expect.kind === "plain") {
    if (score.nativeBlocks + score.otherVisualBlocks > 0)
      reasons.push("A card, chart, diagram or widget block was used where plain text was expected.");
    if (score.markdownTables > 0) reasons.push("A Markdown table was used where plain text was expected.");
    if (score.proseWords === 0) reasons.push("The answer has no text.");
  } else {
    const expected = testCase.expect;
    if (score.nativeBlocks === 0) reasons.push("No orvlet-ui block.");
    if (score.unclosedNativeBlocks > 0) reasons.push("An orvlet-ui block is not closed.");
    if (score.parserErrors.length > 0) reasons.push("The parser rejected at least one record.");
    const candidates = components.filter((component) => expected.types.includes(component.type));
    if (candidates.length === 0) reasons.push(`No ${expected.types.join(" or ")} card.`);
    else if (expected.check && !candidates.some((component) => satisfiesCheck(component, expected.check!))) {
      reasons.push(`The ${expected.types.join(" or ")} card fails its content check (${expected.check.kind}).`);
      const linked = expected.check;
      const first = candidates[0]!;
      if (linked.kind === "linkedWhatIf" && first.type === "whatif") reasons.push(...gradeLinkedWhatIf(first, linked.scenario));
      if (linked.kind === "kindShape") reasons.push(...gradeKindShape(first, linked.check));
      if (linked.kind === "toolShape") reasons.push(...gradeToolShape(first, linked.check));
    }
    for (const component of components) {
      if (component.type === "calculator" && calculatorOutputs(component).some((value) => value === null)) {
        reasons.push(`Calculator "${component.id}" shows an unavailable result at its defaults.`);
      }
    }
    if (score.proseWords < QUALIFICATION_MIN_PROSE_WORDS)
      reasons.push(`Too little prose around the cards (${score.proseWords} words; at least ${QUALIFICATION_MIN_PROSE_WORDS}).`);
  }
  score.passed = reasons.length === 0;
  return score;
}

/** A case that produced no completed answer (time-out, error or a refused request). */
export function unansweredQualificationScore(testCase: QualificationCase, reason: string): QualificationScore {
  return { ...scoreQualificationAnswer(testCase, []), passed: false, reasons: [reason] };
}

export interface QualificationLaneSummary {
  cases: number;
  scored: number;
  passed: number;
  /** Every case of the lane ran and passed. */
  qualified: boolean;
  failedCases: string[];
}

export interface QualificationSummary {
  corpusVersion: number;
  authoring: QualificationLaneSummary;
  selection: QualificationLaneSummary;
  transportAndRendering: string;
}

export function summarizeQualification(
  scores: readonly QualificationScore[],
  corpus: readonly QualificationCase[] = INTERACTIVE_ANSWER_QUALIFICATION_CASES,
  corpusVersion: number = INTERACTIVE_ANSWER_QUALIFICATION_VERSION,
): QualificationSummary {
  const lane = (name: QualificationLane): QualificationLaneSummary => {
    const ids = new Set(corpus.filter((entry) => entry.lane === name).map((entry) => entry.id));
    const latest = new Map<string, QualificationScore>();
    for (const score of scores) if (ids.has(score.caseId)) latest.set(score.caseId, score);
    const passed = [...latest.values()].filter((score) => score.passed).length;
    return {
      cases: ids.size,
      scored: latest.size,
      passed,
      qualified: ids.size > 0 && latest.size === ids.size && passed === ids.size,
      failedCases: [...ids].filter((id) => !latest.get(id)?.passed),
    };
  };
  return {
    corpusVersion,
    authoring: lane("authoring"),
    selection: lane("selection"),
    transportAndRendering: "Qualified separately with scripted output; not measured by this instrument.",
  };
}
