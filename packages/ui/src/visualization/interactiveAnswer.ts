import { z } from "zod";
import { parseChartSpec } from "./chartSpec.js";
import { EMPTY_PENDING_HINT, pendingCardHint, type PendingCardHint } from "./interactiveAnswerPending.js";
import { checklistComponentSchema, formComponentSchema } from "./interactiveAnswerFormModel.js";
import { whatIfComponentSchema } from "./interactiveAnswerWhatIfModel.js";
import { diagramComponentSchema } from "./interactiveAnswerDiagramModel.js";
import { sceneComponentSchema } from "./interactiveAnswerSceneModel.js";
import { boardComponentSchema } from "./interactiveAnswerBoardModel.js";
import { splitComponentSchema } from "./interactiveAnswerSplitModel.js";
import { lessonComponentSchema } from "./interactiveAnswerLessonModel.js";
import { flashcardsComponentSchema } from "./interactiveAnswerFlashcardsModel.js";
import { productsComponentSchema } from "./interactiveAnswerProductsModel.js";
import { placesComponentSchema } from "./interactiveAnswerPlacesModel.js";
import { careerComponentSchema } from "./interactiveAnswerCareerModel.js";
import { planComponentSchema } from "./interactiveAnswerPlanModel.js";
import { toolComponentSchema } from "./interactiveAnswerToolModel.js";
import {
  answerComponentBase as base,
  answerFollowUpPromptIssue,
  answerFollowUpSchema,
  answerId as id,
  answerLabel as label,
  evaluateAnswerExpression,
  validateAnswerExpression as validateExpression,
} from "./interactiveAnswerPrimitives.js";

export { evaluateAnswerExpression, type Expression } from "./interactiveAnswerPrimitives.js";

export const ANSWER_MAX_BYTES = 256 * 1024;
export const ANSWER_MAX_RECORD_BYTES = 64 * 1024;
export const ANSWER_MAX_COMPONENTS = 32;
const text = z.string().max(2_000);
const cell = z.union([z.string().max(500), z.number().finite(), z.boolean(), z.null()]);
const input = z
  .strictObject({
    id,
    label,
    value: z.number().finite(),
    min: z.number().finite(),
    max: z.number().finite(),
    step: z.number().positive().finite().optional(),
  })
  .refine(
    (field) => field.min < field.max && field.value >= field.min && field.value <= field.max,
    "A field's default must be inside its numeric range.",
  );

const calculator = z
  .strictObject({
    ...base,
    type: z.literal("calculator"),
    inputs: z.array(input).min(1).max(12),
    outputs: z
      .array(
        z.strictObject({
          label,
          expression: z.unknown(),
          prefix: z.string().max(24).optional(),
          suffix: z.string().max(24).optional(),
          precision: z.number().int().min(0).max(8).optional(),
        }),
      )
      .min(1)
      .max(8),
    followUp: answerFollowUpSchema.optional(),
  })
  .superRefine((value, context) => {
    const fields = new Set(value.inputs.map((field) => field.id));
    if (fields.size !== value.inputs.length)
      context.addIssue({ code: "custom", path: ["inputs"], message: "Duplicate input ID." });
    for (const [index, output] of value.outputs.entries()) {
      if (!validateExpression(output.expression, fields)) {
        context.addIssue({
          code: "custom",
          path: ["outputs", index, "expression"],
          message: "Invalid arithmetic operation, input reference or expression limit.",
        });
      }
    }
    const followUpIssue = answerFollowUpPromptIssue(value.followUp?.prompt, fields);
    if (followUpIssue)
      context.addIssue({ code: "custom", path: ["followUp", "prompt"], message: followUpIssue });
  });

const componentSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...base,
    type: z.literal("metrics"),
    items: z
      .array(z.strictObject({ label, value: label, detail: text.optional() }))
      .min(1)
      .max(8),
  }),
  z.strictObject({
    ...base,
    type: z.literal("comparison"),
    options: z
      .array(z.strictObject({ title: label, items: z.array(text).min(1).max(12) }))
      .min(2)
      .max(4),
  }),
  z.strictObject({
    ...base,
    type: z.literal("steps"),
    items: z
      .array(z.strictObject({ title: label, text }))
      .min(1)
      .max(20),
  }),
  z
    .strictObject({
      ...base,
      type: z.literal("table"),
      columns: z.array(label).min(1).max(8),
      rows: z.array(z.array(cell).max(8)).max(100),
    })
    .refine(
      (value) => value.rows.every((row) => row.length === value.columns.length),
      "Table rows must match the column count.",
    ),
  z
    .strictObject({
      ...base,
      type: z.literal("quiz"),
      question: text,
      options: z.array(label).min(2).max(8),
      answer: z.number().int().min(0),
      explanation: text,
      followUp: answerFollowUpSchema.optional(),
    })
    .superRefine((value, context) => {
      if (value.answer >= value.options.length)
        context.addIssue({ code: "custom", path: [], message: "The answer must identify an option." });
      const followUpIssue = answerFollowUpPromptIssue(value.followUp?.prompt, null);
      if (followUpIssue)
        context.addIssue({ code: "custom", path: ["followUp", "prompt"], message: followUpIssue });
    }),
  z
    .strictObject({ ...base, type: z.literal("chart"), spec: z.record(z.string(), z.unknown()) })
    .refine(
      (value) => parseChartSpec(JSON.stringify(value.spec)).ok,
      "Unsupported chart. Use inline values and the Orvlet chart subset.",
    ),
  calculator,
  formComponentSchema,
  checklistComponentSchema,
  whatIfComponentSchema,
  diagramComponentSchema,
  sceneComponentSchema,
  boardComponentSchema,
  splitComponentSchema,
  lessonComponentSchema,
  flashcardsComponentSchema,
  productsComponentSchema,
  placesComponentSchema,
  careerComponentSchema,
  planComponentSchema,
  toolComponentSchema,
]);

const REJECTION_DETAIL_MAX_CHARS = 120;
const REJECTION_LOCATION_MAX_CHARS = 60;

const bounded = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/**
 * Names where a record was refused, as the text that follows "invalid fields"; model-authored key
 * names are quoted and shortened. Unexpected keys inside a nested record are preceded by that
 * record's path (`at items.1 (unexpected "icon")`).
 */
function describeRejection(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return " (invalid record)";
  const path = issue.path.map(String).join(".");
  if (issue.code === "unrecognized_keys") {
    const keys = `unexpected ${issue.keys.map((key) => JSON.stringify(key.slice(0, 40))).join(", ")}`;
    const location = path ? ` at ${bounded(path, REJECTION_LOCATION_MAX_CHARS)}` : "";
    return `${location} (${bounded(keys, REJECTION_DETAIL_MAX_CHARS)})`;
  }
  const detail =
    issue.code === "custom"
      ? `${path ? `at ${path}: ` : ""}${issue.message.replace(/\.$/u, "")}`
      : path
        ? `at ${path}`
        : "not a component object";
  return ` (${bounded(detail, REJECTION_DETAIL_MAX_CHARS)})`;
}

export type AnswerComponent = z.infer<typeof componentSchema>;
export type CalculatorComponent = Extract<AnswerComponent, { type: "calculator" }>;

/**
 * One refused record in structured form (row 1954): the 1-based line, the card type the
 * record claimed (null when it named none), and the first field path refused at ("" at the
 * record root). Carries paths and type names only — never record content.
 */
export interface AnswerRejection {
  line: number;
  cardType: string | null;
  firstFieldPath: string;
}

export type AnswerParse = {
  components: AnswerComponent[];
  errors: string[];
  rejections: AnswerRejection[];
  pending: boolean;
  /** Type and title of the record still streaming, when pending and already visible. */
  pendingCard?: PendingCardHint;
};

function claimedCardType(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) return null;
  const type = (raw as Record<string, unknown>).type;
  return typeof type === "string" && type.length > 0 && type.length <= 40 ? type : null;
}

export function parseInteractiveAnswer(source: string, streaming = false): AnswerParse {
  const result: AnswerParse = { components: [], errors: [], rejections: [], pending: false };
  if (new TextEncoder().encode(source).byteLength > ANSWER_MAX_BYTES) {
    result.errors.push("This interactive answer exceeds the 256 KiB limit.");
    return result;
  }
  const lines = source.trimEnd().split("\n");
  const ids = new Set<string>();
  let recordCount = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!.trim();
    if (!line) continue;
    if (++recordCount > ANSWER_MAX_COMPONENTS) {
      result.errors.push("Only the first 32 components can be shown.");
      break;
    }
    if (new TextEncoder().encode(line).byteLength > ANSWER_MAX_RECORD_BYTES) {
      result.errors.push(`Line ${index + 1} exceeds the 64 KiB component limit.`);
      result.rejections.push({ line: index + 1, cardType: null, firstFieldPath: "" });
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      if (streaming && index === lines.length - 1) {
        result.pending = true;
        result.pendingCard = pendingCardHint(line);
      }
      else {
        result.errors.push(`Line ${index + 1} is not a complete JSON component.`);
        result.rejections.push({ line: index + 1, cardType: null, firstFieldPath: "" });
      }
      continue;
    }
    const parsed = componentSchema.safeParse(raw);
    if (!parsed.success) {
      result.errors.push(
        `Line ${index + 1} has an unsupported component or invalid fields${describeRejection(parsed.error)}.`,
      );
      result.rejections.push({
        line: index + 1,
        cardType: claimedCardType(raw),
        firstFieldPath: (parsed.error.issues[0]?.path ?? []).map(String).join("."),
      });
      continue;
    }
    if (ids.has(parsed.data.id)) {
      result.errors.push(`Line ${index + 1} repeats a component ID.`);
      result.rejections.push({ line: index + 1, cardType: parsed.data.type, firstFieldPath: "id" });
      continue;
    }
    ids.add(parsed.data.id);
    result.components.push(parsed.data);
  }
  if (!source.trim()) {
    if (streaming) {
      result.pending = true;
      result.pendingCard = EMPTY_PENDING_HINT;
    } else result.errors.push("This interactive answer is empty.");
  }
  return result;
}

export function answerInputValues(
  component: CalculatorComponent,
  drafts: Record<string, string>,
): Record<string, number> | null {
  const values: Record<string, number> = {};
  for (const field of component.inputs) {
    const draft = drafts[field.id] ?? String(field.value);
    const value = draft.trim() ? Number(draft) : NaN;
    if (!Number.isFinite(value) || value < field.min || value > field.max) return null;
    values[field.id] = value;
  }
  return values;
}

/** What a calculator output shows for these inputs; the card and follow-up drafts share it. */
export function calculatorOutputText(
  output: CalculatorComponent["outputs"][number],
  values: Record<string, number> | null,
): string {
  const result = values ? evaluateAnswerExpression(output.expression, values) : null;
  if (result === null) return "Unavailable for these inputs";
  const precision = output.precision ?? 2;
  const number = result.toLocaleString("en-US", {
    maximumFractionDigits: precision,
    minimumFractionDigits: precision,
  });
  return `${output.prefix ?? ""}${number}${output.suffix ?? ""}`;
}
