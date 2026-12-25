// The JSON Schemas of the AnswerCard tool's cards (specs/intelligent-answers.md, "Constrained card
// generation"), derived from the production parser's own Zod schemas so the two cannot drift. A test
// compares the result with the copy checked in to @orvlet/shared, which the agent runtime offers to
// the model; the parser stays the only authority on what renders.
import { z } from "zod";
import { boardComponentSchema } from "./interactiveAnswerBoardModel.js";
import { careerComponentSchema } from "./interactiveAnswerCareerModel.js";
import { diagramComponentSchema } from "./interactiveAnswerDiagramModel.js";
import { formComponentSchema } from "./interactiveAnswerFormModel.js";
import { placesComponentSchema } from "./interactiveAnswerPlacesModel.js";
import { sceneComponentSchema } from "./interactiveAnswerSceneModel.js";
import { whatIfComponentSchema } from "./interactiveAnswerWhatIfModel.js";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
type JsonObject = { [key: string]: JsonValue };

/** Where an expression slot points: the tool input schema defines `expression` at its root. */
export const ANSWER_CARD_EXPRESSION_REF = "#/$defs/expression";

// Keywords that constrained decoders refuse (the Orvlet Engine's subset refuses `pattern`,
// `propertyNames` and `format`, and number bounds; specs/orvlet-engine-structured-output.md). A
// schema outside that subset would be constrained only as "any JSON object", so they are dropped
// here; the parser still checks every one of them after generation.
const DROPPED_KEYWORDS = new Set(["$schema", "pattern", "propertyNames", "format"]);
const NUMBER_BOUNDS = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"];

const isObject = (value: JsonValue): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Rewrites a generated schema into the subset local constrained decoders compile. */
function forConstrainedDecoding(node: JsonValue): JsonValue {
  if (Array.isArray(node)) return node.map(forConstrainedDecoding);
  if (!isObject(node)) return node;
  // Zod writes an unconstrained value (`z.unknown()`) as `{}`; on these cards that is always an
  // arithmetic expression (state, series, outputs, stop conditions, notes and figure tones).
  if (Object.keys(node).length === 0) return { $ref: ANSWER_CARD_EXPRESSION_REF };
  // A fixed-length tuple (a scene polygon's [x, y] point) is refused by the subset; it becomes an
  // array of that many items of the tuple's one element type. The parser still checks each point.
  if (Array.isArray(node.prefixItems)) {
    const items = node.prefixItems as JsonValue[];
    const { prefixItems: _prefixItems, items: _rest, ...others } = node;
    return forConstrainedDecoding({ ...others, items: items[0] ?? {}, minItems: items.length, maxItems: items.length });
  }
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(node)) {
    if (DROPPED_KEYWORDS.has(key)) continue;
    if (node.type === "number" && NUMBER_BOUNDS.includes(key)) continue;
    out[key === "oneOf" ? "anyOf" : key] = key === "properties" && isObject(value)
      ? Object.fromEntries(Object.entries(value).map(([name, schema]) => [name, forConstrainedDecoding(schema)]))
      : forConstrainedDecoding(value);
  }
  return out;
}

const toSchema = (schema: z.ZodType) =>
  forConstrainedDecoding(z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as JsonValue) as JsonObject;

/**
 * The card types the AnswerCard tool offers, each as a JSON Schema in the constrained subset. The
 * order is the tool's: the core types (career, whatif) first, then the row 1464 kinds — places (map),
 * diagram (schematic, with illustrated stages as its stepper), scene, board (image board) and form
 * (form with explicit local actions).
 */
export function answerCardToolCardSchemas(): Record<"career" | "whatif" | "places" | "diagram" | "scene" | "board" | "form", JsonObject> {
  return {
    career: toSchema(careerComponentSchema),
    whatif: toSchema(whatIfComponentSchema),
    places: toSchema(placesComponentSchema),
    diagram: toSchema(diagramComponentSchema),
    scene: toSchema(sceneComponentSchema),
    board: toSchema(boardComponentSchema),
    form: toSchema(formComponentSchema),
  };
}
