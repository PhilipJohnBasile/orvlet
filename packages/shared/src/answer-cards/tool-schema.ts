// The AnswerCard JSON Schema definitions of `tool` cards (specs/answer-tools.md, "Model guidance
// and the AnswerCard tool"; specs/intelligent-answers.md, "Constrained card generation"). They are
// part of the hand-sized flattened Full AnswerCard schema: `toolComponent` is one component object
// with a `kind` enum and every kind's fields, in the subset local constrained decoders compile (no
// pattern, format, propertyNames or number bounds). The tool description names each kind's fields;
// the parser in tool-model.ts stays the only authority on them. A test validates every example
// against both the schema and the parser.

const expression = { $ref: "#/$defs/toolExpression" } as const;
const component = { $ref: "#/$defs/toolComponent" } as const;
const action = { $ref: "#/$defs/toolAction" } as const;
const text = { type: "string" } as const;
const number = { type: "number" } as const;
const integer = { type: "integer" } as const;

export const TOOL_CARD_SCHEMA_DEFS = {
  toolExpression: {
    anyOf: [
      { type: "number" },
      { type: "string" },
      { type: "boolean" },
      { type: "null" },
      { type: "array", minItems: 1, maxItems: 9, items: { $ref: "#/$defs/toolExpression" } },
    ],
  },
  toolAction: {
    type: "object",
    additionalProperties: false,
    properties: { set: text, to: expression, reset: text, copy: expression, followUp: expression },
  },
  toolComponent: {
    type: "object",
    additionalProperties: false,
    required: ["kind"],
    properties: {
      kind: {
        enum: [
          "stack", "row", "grid", "card", "text", "metric", "divider", "input", "select", "toggle",
          "slider", "button", "list", "table", "chart", "timer", "celebrate",
        ],
      },
      when: expression,
      children: { type: "array", items: component },
      columns: {
        anyOf: [
          integer,
          { type: "array", items: { type: "object", additionalProperties: false, required: ["label", "value"], properties: { label: text, value: expression } } },
        ],
      },
      title: text,
      text: expression,
      style: { enum: ["body", "heading", "muted", "strong"] },
      label: text,
      value: expression,
      bind: text,
      inputType: { enum: ["text", "number", "date"] },
      placeholder: text,
      options: { type: "array", items: text },
      min: number,
      max: number,
      step: number,
      actions: { type: "array", items: action },
      variant: { enum: ["primary", "secondary"] },
      items: expression,
      detail: expression,
      check: text,
      removable: { type: "boolean" },
      empty: text,
      rows: expression,
      mark: { enum: ["bar", "line", "area", "point"] },
      x: text,
      y: text,
      xType: { enum: ["nominal", "ordinal", "quantitative", "temporal"] },
      mode: { enum: ["countdown", "stopwatch", "interval"] },
      seconds: integer,
      work: integer,
      rest: integer,
      rounds: integer,
      onDone: { type: "array", items: action },
      message: text,
    },
  },
} as const;
