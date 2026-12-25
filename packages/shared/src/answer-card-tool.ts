/**
 * The AnswerCard tool (specs/intelligent-answers.md, "Constrained card generation"): a desktop agent
 * shows a card of one of the offered types by passing it as the tool's input instead of writing it in an
 * `orvlet-ui` fence. Providers that constrain tool arguments to their schema (llama.cpp grammars, the
 * Orvlet Engine's constrained tool calls) then generate a card whose JSON is well formed and shaped
 * like the record; the handler's validation and the renderer's strict parser remain the only
 * authorities on what is shown. Pure.
 *
 * Two advertised shapes (specs/provider-neutral-models.md, "Prompt size"): the core schema a
 * Compact 32K-64K window is offered is the parser-generated career/whatif union, kept strict for
 * small local models; the Full schema is hand-sized and flattened — one card object carrying every
 * type's fields, the description naming each type's fields — because the generated union outgrew
 * the Full seed budget at a 65,536-token window.
 */
import { ANSWER_CARD_TOOL_CARD_SCHEMAS } from "./answer-card-tool-schemas.generated.js";
import { TOOL_CARD_SCHEMA_DEFS } from "./answer-cards/tool-schema.js";

export const ANSWER_CARD_TOOL_NAME = "AnswerCard";
/**
 * Every card type the tool offers: the core types (career and whatif, whose what-if card is the
 * linked plot) and the row 1464 kinds: places (a map of points), diagram (a schematic whose stages
 * are its illustrated stepper), scene, board (an image board) and form (a form with explicit local
 * actions), plus tool (native primitives composed with shared local state, specs/answer-tools.md). Other
 * card types stay in an `orvlet-ui` fence.
 */
export const ANSWER_CARD_TOOL_TYPES = ["career", "whatif", "places", "diagram", "scene", "board", "form", "tool"] as const;
export type AnswerCardToolType = (typeof ANSWER_CARD_TOOL_TYPES)[number];
/** The types a Compact model with a 32K-64K window is offered, keeping its schema at about 2,600 tokens. */
export const ANSWER_CARD_TOOL_CORE_TYPES = ["career", "whatif"] as const satisfies readonly AnswerCardToolType[];

/** An arithmetic expression: a number, a name, or `[operation, ...operands]` (at most three). */
export const ANSWER_CARD_EXPRESSION_SCHEMA = {
  anyOf: [
    { type: "number" },
    { type: "string" },
    { type: "array", minItems: 2, maxItems: 4, items: { $ref: "#/$defs/expression" } },
  ],
} as const;

/** Revises an earlier card by id instead of repeating it (specs/intelligent-answers.md). Full schema only. */
const ANSWER_CARD_PATCH_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["card", "ops"],
  properties: {
    card: { type: "string" },
    ops: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["op", "path"],
        properties: {
          op: { enum: ["replace", "add", "remove"] },
          path: { type: "string" },
          value: { anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }, { type: "object" }, { type: "array" }] },
        },
      },
    },
  },
} as const;

function coreInputSchema() {
  return {
    type: "object",
    additionalProperties: false,
    required: ["card"],
    properties: {
      card: {
        description: `One complete ${ANSWER_CARD_TOOL_CORE_TYPES.join(", ")} card record, exactly as it would appear on an orvlet-ui line.`,
        anyOf: ANSWER_CARD_TOOL_CORE_TYPES.map((type) => ANSWER_CARD_TOOL_CARD_SCHEMAS[type]),
      },
    },
    $defs: { expression: ANSWER_CARD_EXPRESSION_SCHEMA },
  } as const;
}

// The hand-sized flattened Full schema. One card object: `type` is an enum of every offered type and
// the properties are the union of their fields, with shared definitions for the shapes several types
// reuse. Only the card itself is closed and required-checked here; per-type and per-kind fields,
// limits and references are the handler's and parser's to enforce, and the description below names
// each type's fields (the Compact Whiteboard shape, specs/provider-neutral-models.md "Prompt size").
const STR = { type: "string" } as const;
const NUM = { type: "number" } as const;
const INT = { type: "integer" } as const;
const BOOL = { type: "boolean" } as const;
const OBJ = { type: "object" } as const;
// One recursive expression definition serves every flattened slot; it admits every arithmetic
// expression too, and each card's own grammar stays the handler's and parser's to check.
const EXPR = { $ref: "#/$defs/toolExpression" } as const;
const FIELD = { $ref: "#/$defs/field" } as const;
const OUTPUT = { $ref: "#/$defs/output" } as const;
const arrayOf = (items: unknown) => ({ type: "array", items }) as const;
const obj = (properties: Record<string, unknown>) => ({ type: "object", properties }) as const;

const FULL_CARD_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["id", "type", "title"],
  properties: {
    id: STR,
    type: { type: "string", enum: [...ANSWER_CARD_TOOL_TYPES] },
    title: STR,
    summary: STR,
    listing: obj({
      id: STR, title: STR, closesOn: STR, checkedOn: STR,
      criteria: arrayOf(obj({ id: STR, text: STR, kind: { enum: ["required", "preferred"] } })),
    }),
    sources: arrayOf(obj({ id: STR, label: STR, path: STR })),
    evidence: arrayOf(obj({
      id: STR, criterion: STR, source: STR, quote: STR, uncertainty: { enum: ["none", "partial", "unclear"] }, note: STR,
    })),
    missing: arrayOf(STR),
    inputs: arrayOf(FIELD),
    fields: arrayOf(FIELD),
    steps: { anyOf: [INT, STR] },
    state: arrayOf(obj({
      id: STR, name: STR, label: STR, initial: EXPR, next: EXPR,
      value: { anyOf: [{ type: "number" }, { type: "string" }, { type: "boolean" }, { type: "array" }, { type: "object" }] },
    })),
    x: obj({ label: STR, expression: EXPR, categories: arrayOf(STR) }),
    yLabel: STR,
    mark: { enum: ["line", "area", "point", "bar"] },
    series: arrayOf(OUTPUT),
    stopWhen: obj({ value: EXPR, below: NUM }),
    outputs: arrayOf(OUTPUT),
    histogram: OBJ,
    presets: arrayOf(obj({ label: STR, values: OBJ })),
    notes: arrayOf(obj({ text: STR, when: EXPR })),
    figure: obj({ tones: arrayOf(STR), parts: arrayOf(OBJ) }),
    followUp: obj({ label: STR, prompt: STR }),
    groups: arrayOf(OBJ),
    places: arrayOf(OBJ),
    itinerary: arrayOf(STR),
    parts: arrayOf(OBJ),
    stages: arrayOf(OBJ),
    regions: arrayOf(OBJ),
    swatches: arrayOf(OBJ),
    layout: { enum: ["gallery", "mosaic", "comparison"] },
    filters: arrayOf(OBJ),
    items: arrayOf(OBJ),
    seed: INT,
    root: { $ref: "#/$defs/toolComponent" },
  },
} as const;

const FULL_DEFS = {
  field: obj({
    id: STR, kind: { enum: ["select", "text", "range", "toggle"] }, label: STR,
    options: arrayOf({ anyOf: [STR, obj({ label: STR, number: NUM })] }),
    value: { anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }] },
    placeholder: STR, maxLength: INT, multiline: BOOL, min: NUM, max: NUM, step: NUM,
  }),
  output: {
    type: "object",
    additionalProperties: false,
    required: ["label"],
    properties: {
      id: STR, label: STR, expression: EXPR, template: STR, prefix: STR, suffix: STR, precision: INT, when: OBJ,
    },
  },
  ...TOOL_CARD_SCHEMA_DEFS,
} as const;

function fullInputSchema() {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      patch: ANSWER_CARD_PATCH_SCHEMA,
      card: {
        description: "One complete card record, exactly as on an orvlet-ui line.",
        ...FULL_CARD_SCHEMA,
      },
    },
    $defs: FULL_DEFS,
  } as const;
}

function description(types: readonly AnswerCardToolType[]): string {
  return [
    `Shows one ${types.join(", ")} card in your answer, exactly as if you had written it on an orvlet-ui line, and checks its format.`,
    `Use it instead of a fenced block for these card types; every other card type still goes in an orvlet-ui fence.`,
    "Write your prose as usual; do not repeat the card in a fence.",
    ...(types.includes("tool") ? ["To change a card you showed earlier, pass patch {card: its id, ops} instead of a new card; ops replace, add or remove at dotted paths such as fields.1.label (add to a list at an index or -; id and type cannot change), and the user's entries are kept."] : []),
    ...(types.includes("tool")
      ? [
          "Every card takes id, type and title (summary optional) plus its type's fields — career: listing, sources, evidence, missing. whatif: inputs, steps, state, x, series, optionally yLabel, mark, stopWhen, outputs, histogram, presets, notes, figure, followUp. places: groups[{id,label}], places[{id,name,lat,lon,group,summary,details[{label,value}],images[{path,alt,credit}],source{label,reference,checkedOn},offer{text,checkedOn}}], itinerary. diagram: parts[{id,label,description,shape,category,offset{x,y}}], stages[{id,label,text,parts,caption,hint}]. scene: regions[{id,label,shape,color,fixed}], swatches[{id,label,color}]. board: layout, filters[{id,label,options[{label,color}]}], items[{id,title,caption,image{src,alt},credit,tags}]. form: fields, outputs, followUp. tool: seed, state, root. A shape is {kind:rect|ellipse,x,y,width,height}, {kind:line,x1,y1,x2,y2} or, in a scene, {kind:polygon,points:[[x,y],...]}.",
          'A tool card builds a small working tool: declare state [{name, value}], then root is one component ({kind: stack|row|grid|card|text|metric|divider|input|select|toggle|slider|button|list|table|chart|timer|celebrate}). By kind: containers (stack, row, grid with columns, card with title) take children; text takes text and style; metric label and value; input, select (options), toggle and slider (min, max, step) take label and bind; button label and actions; list bind or items plus text; table rows and columns; chart rows, mark, x, y; timer label and mode; celebrate when and message; divider kind only. Any kind may take when.',
          'Every state reference starts with $ ($items, $start, $tip); a bare word is literal text. Inputs bind a state name; buttons run actions [{set, to}|{reset}|{copy}|{followUp}]; a list\'s text must name a field every item has. Values are expressions: a number, text, "$name", "$item.field" inside list or table rows, "$index" in table rows, or [function, ...arguments].',
          'Recipes: shopping list: state items [{text, done}] and draft ""; list bind items, text "$item.text", check "done", removable true; a button action sets items to ["append","$items",["record","text","$draft","done",false]]. Day planner: date input bind start; table rows ["range",4] with Date ["formatDate",["addDays","$start","$index"]]. Bill split: number input bind tip (start 15); table rows "$orders" (state [{name, amount}]) with Pays ["format",["mul","$item.amount",["add",1,["div","$tip",100]]],2]. Workout timer: {kind:"timer",mode:"interval",work:40,rest:20,rounds:8}.',
          'A timer\'s mode is countdown (seconds), stopwatch, or interval (work, rest, rounds).',
          'An expression may call an installed, enabled plugin\'s declared answer function as ["plugin","<pluginId>::<function>", ...arguments]; without an enabled declaration it shows —, so never invent one.',
        ]
      : []),
  ].join(" ");
}

export const ANSWER_CARD_TOOL_INPUT_SCHEMA = fullInputSchema();
export const ANSWER_CARD_TOOL_DESCRIPTION = description(ANSWER_CARD_TOOL_TYPES);
export const ANSWER_CARD_TOOL_CORE_INPUT_SCHEMA = coreInputSchema();
export const ANSWER_CARD_TOOL_CORE_DESCRIPTION = description(ANSWER_CARD_TOOL_CORE_TYPES);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The card of an AnswerCard input, or null when the input does not hold one of the offered types. */
export function answerCardFromToolInput(input: unknown): Record<string, unknown> | null {
  if (!isRecord(input) || !isRecord(input.card)) return null;
  const type = input.card.type;
  return typeof type === "string" && (ANSWER_CARD_TOOL_TYPES as readonly string[]).includes(type) ? input.card : null;
}

/** The raw `patch` of an AnswerCard input that revises an earlier card, or null when the input has none. */
export function answerCardPatchFromToolInput(input: unknown): unknown {
  return isRecord(input) && "patch" in input && !("card" in input) ? input.patch : null;
}

/** The `orvlet-ui` source of a card shown through the tool: its record on one line, unchanged. */
export function answerCardSource(card: Record<string, unknown>): string {
  return JSON.stringify(card);
}
