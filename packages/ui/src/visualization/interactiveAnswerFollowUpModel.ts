import {
  answerInputValues,
  calculatorOutputText,
  type AnswerComponent,
  type CalculatorComponent,
} from "./interactiveAnswer.js";
import {
  answerChecklistChecked,
  answerChecklistText,
  answerFormResult,
  answerFormValues,
  displayFieldValue,
  type FormField,
  type FormValue,
} from "./interactiveAnswerFormModel.js";
import { ANSWER_FOLLOW_UP_PLACEHOLDER } from "./interactiveAnswerPrimitives.js";
import {
  whatIfRowAxis,
  formatWhatIfNumber,
  simulateWhatIf,
  whatIfAxisLabel,
  whatIfInspectedIndex,
  whatIfUnplottedState,
  whatIfValues,
} from "./interactiveAnswerWhatIfModel.js";

// Follow-up drafts from answer choices (specs/intelligent-answers.md, "Follow-up drafts from answer
// choices"). Pure: the draft is plain text built from the card's re-validated values. Placing it in
// the composer belongs to the conversation pane; nothing here can send, call or reach anything.

export const ANSWER_FOLLOW_UP_DRAFT_MAX_CHARS = 16_000;
export const ANSWER_FOLLOW_UP_RESULT_MAX_CHARS = 500;

export type FollowUpComponent = Extract<
  AnswerComponent,
  { type: "calculator" | "form" | "whatif" | "checklist" | "quiz" }
>;
type QuizComponent = Extract<AnswerComponent, { type: "quiz" }>;

/** The state a follow-up reads; the same entry the card's controls write. */
export interface FollowUpState {
  drafts?: Readonly<Record<string, unknown>>;
  values?: Readonly<Record<string, unknown>>;
  checked?: Readonly<Record<string, unknown>>;
  selected?: unknown;
  step?: unknown;
}

const DEFAULT_LABELS: Record<FollowUpComponent["type"], string> = {
  calculator: "Ask about these inputs",
  form: "Ask about these choices",
  whatif: "Ask about these inputs",
  checklist: "Ask about my progress",
  quiz: "Ask about my answer",
};

export function isFollowUpComponent(component: AnswerComponent): component is FollowUpComponent {
  return (
    component.type === "calculator" ||
    component.type === "form" ||
    component.type === "whatif" ||
    component.type === "checklist" ||
    component.type === "quiz"
  );
}

export function answerFollowUpLabel(component: FollowUpComponent): string {
  return component.followUp?.label ?? DEFAULT_LABELS[component.type];
}

/** The chosen quiz option, re-validated against the record; null before a valid choice. */
export function answerQuizSelection(component: QuizComponent, stored: unknown): number | null {
  return typeof stored === "number" &&
    Number.isInteger(stored) &&
    stored >= 0 &&
    stored < component.options.length
    ? stored
    : null;
}

/** The calculator's entered numbers exactly as the card validates them; null while any is invalid. */
export function answerCalculatorValues(
  component: CalculatorComponent,
  stored: Readonly<Record<string, unknown>> | undefined,
): Record<string, number> | null {
  const drafts: Record<string, string> = {};
  for (const field of component.inputs) {
    const draft = stored && Object.hasOwn(stored, field.id) ? stored[field.id] : undefined;
    if (typeof draft === "string") drafts[field.id] = draft;
  }
  return answerInputValues(component, drafts);
}

/** A quiz needs a chosen option and a calculator valid numbers; other cards can always ask. */
export function answerFollowUpReady(component: FollowUpComponent, state: FollowUpState): boolean {
  if (component.type === "quiz") return answerQuizSelection(component, state.selected) !== null;
  if (component.type === "calculator") return answerCalculatorValues(component, state.drafts) !== null;
  return true;
}

/** Answer and field text stays plain: `](` cannot open a Markdown link (a plugin or file reference). */
export function plainFollowUpText(text: string): string {
  return text.replaceAll("](", "] (");
}

function cap(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function fieldText(field: FormField, value: FormValue | undefined): string {
  const text = value === undefined ? "" : displayFieldValue(field, value);
  return text || "—";
}

function line(label: string, value: string): string {
  return `- ${label}: ${value}`;
}

/** The heading, one line per field and each field's display text for prompt placeholders. */
function fieldBlock(
  heading: string,
  fields: ReadonlyArray<{ id: string; label: string; text: string }>,
): { block: string; display: Record<string, string> } {
  return {
    block: [heading, ...fields.map((field) => line(field.label, field.text))].join("\n"),
    display: Object.fromEntries(fields.map((field) => [field.id, field.text])),
  };
}

function formFields(fields: readonly FormField[], values: Readonly<Record<string, FormValue>>) {
  return fields.map((field) => ({ id: field.id, label: field.label, text: fieldText(field, values[field.id]) }));
}

function resultBlock(heading: string, lines: ReadonlyArray<{ label: string; value: string }>): string | null {
  if (lines.length === 0) return null;
  return [
    heading,
    ...lines.map((entry) => line(entry.label, cap(entry.value, ANSWER_FOLLOW_UP_RESULT_MAX_CHARS))),
  ].join("\n");
}

function promptText(component: FollowUpComponent, display: Readonly<Record<string, string>>): string | null {
  const prompt = component.followUp?.prompt;
  if (!prompt) return null;
  return prompt.replace(ANSWER_FOLLOW_UP_PLACEHOLDER, (match, name: string) =>
    Object.hasOwn(display, name) ? display[name]! : match,
  );
}

function valueBlocks(component: FollowUpComponent, state: FollowUpState): {
  blocks: string[];
  display: Record<string, string>;
} | null {
  const title = `"${component.title}"`;
  switch (component.type) {
    case "calculator": {
      const values = answerCalculatorValues(component, state.drafts);
      if (!values) return null;
      const inputs = fieldBlock(
        `My inputs in ${title}:`,
        component.inputs.map((field) => ({
          id: field.id,
          label: field.label,
          text: values[field.id]!.toLocaleString("en-US", { maximumFractionDigits: 8 }),
        })),
      );
      const result = resultBlock(
        "Result:",
        component.outputs.map((output) => ({ label: output.label, value: calculatorOutputText(output, values) })),
      );
      return { blocks: [inputs.block, ...(result ? [result] : [])], display: inputs.display };
    }
    case "form": {
      const values = answerFormValues(component, state.values);
      const fields = fieldBlock(`My choices in ${title}:`, formFields(component.fields, values));
      const result = resultBlock("Result:", answerFormResult(component, values));
      return { blocks: [fields.block, ...(result ? [result] : [])], display: fields.display };
    }
    case "whatif": {
      const values = whatIfValues(component, state.values);
      const simulation = simulateWhatIf(component, values);
      const fields = fieldBlock(`My inputs in ${title}:`, formFields(component.inputs, values));
      const blocks = [fields.block];
      const result = resultBlock("Result:", simulation.outputs);
      if (result) blocks.push(result);
      // The inspected row counts only once the user has moved Inspect step.
      if (typeof state.step === "number") {
        const row = simulation.rows[whatIfInspectedIndex(simulation, state.step)];
        if (row) {
          const inspected = [
            ...component.series.map((series, index) => {
              const value = row.series[index];
              return {
                label: series.label,
                value: value === null || value === undefined ? "—" : formatWhatIfNumber(value, series),
              };
            }),
            ...whatIfUnplottedState(component).map((variable) => ({
              label: variable.label,
              value: formatWhatIfNumber(row.state[variable.id]!, variable),
            })),
          ];
          const block = resultBlock(
            `At ${whatIfAxisLabel(component)} ${whatIfRowAxis(component, row)}:`,
            inspected,
          );
          if (block) blocks.push(block);
        }
      }
      return { blocks, display: fields.display };
    }
    case "checklist": {
      const checked = answerChecklistChecked(component, state.checked);
      return {
        blocks: [`My progress in this checklist:\n${answerChecklistText(component, checked)}`],
        display: {},
      };
    }
    case "quiz": {
      const selected = answerQuizSelection(component, state.selected);
      if (selected === null) return null;
      const verdict = selected === component.answer ? "marked correct" : "marked incorrect";
      return {
        blocks: [
          [
            `About the quiz ${title}:`,
            `Question: ${component.question}`,
            `My answer: ${component.options[selected]!} (${verdict})`,
          ].join("\n"),
        ],
        display: {},
      };
    }
  }
}

/**
 * The editable follow-up draft for the card's current values, or null when there is nothing to ask
 * about yet (a quiz without a chosen option, a calculator with an invalid number). An authored prompt
 * comes first; the values always follow.
 */
export function answerFollowUpDraft(component: FollowUpComponent, state: FollowUpState): string | null {
  const content = valueBlocks(component, state);
  if (!content) return null;
  const body = content.blocks.join("\n\n");
  const prompt = promptText(component, content.display);
  let draft = prompt ? `${prompt}\n\n${body}` : body;
  // The parser already requires a prompt to start with a letter or digit; never let a draft start
  // as a slash command or shell command even if a record bypassed it.
  if (!/^[\p{L}\p{N}]/u.test(draft)) draft = body;
  return cap(plainFollowUpText(draft), ANSWER_FOLLOW_UP_DRAFT_MAX_CHARS);
}
