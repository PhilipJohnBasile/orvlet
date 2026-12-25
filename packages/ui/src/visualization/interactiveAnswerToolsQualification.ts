// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Content checks of the composable-tools corpus (specs/answer-tools.md, "Qualification"): each check
// drives the model's own tool card through the production evaluator and action runner, as a person
// would, and states why it fails. Pure: no I/O, network or React; imports stay relative because the
// runner loads this outside the UI package.
import type { AnswerComponent } from "./interactiveAnswer.js";
import {
  evaluateToolExpression,
  runToolActions,
  toolDefaults,
  toolDisplayText,
  toolRoot,
  toolScope,
  type ToolCard,
  type ToolComponent,
  type ToolValue,
} from "./interactiveAnswerToolModel.js";

export type ToolShapeCheck =
  /** A bound list with check and remove; typing `item` into a text input and pressing a button appends it. */
  | { shape: "shoppingList"; item: string }
  /** Setting the date input to `start` shows every date in `dates` (ISO or "Mon 2 Nov 2026"), and another start changes them. */
  | { shape: "dayPlanner"; start: string; dates: readonly string[] }
  /** Every number in `amounts` is shown (±0.01), and changing the number input matching `input` changes one of them. */
  | { shape: "amounts"; amounts: readonly number[]; input: string }
  /** A timer of `mode` with these settings. */
  | { shape: "timer"; mode: "countdown" | "stopwatch" | "interval"; seconds?: number; work?: number; rest?: number; rounds?: number };

function walk(node: ToolComponent, visit: (node: ToolComponent) => void) {
  visit(node);
  for (const child of node.children ?? []) walk(child, visit);
}

const components = (card: ToolCard): ToolComponent[] => {
  const all: ToolComponent[] = [];
  walk(toolRoot(card), (node) => all.push(node));
  return all;
};

/** Every text the card shows for these values (visibility rules applied). */
export function toolRenderedTexts(card: ToolCard, values: Record<string, ToolValue>): string[] {
  const out: string[] = [];
  const evaluate = (expression: unknown, item?: ToolValue, index?: number) => evaluateToolExpression(expression, toolScope(card, values, item, index));
  const shown = (node: ToolComponent) => {
    if (node.when === undefined) return true;
    const value = evaluate(node.when);
    return value === true || (typeof value === "number" && value !== 0);
  };
  const visit = (node: ToolComponent) => {
    if (!shown(node)) return;
    if (node.kind === "text") out.push(toolDisplayText(evaluate(node.text)));
    if (node.kind === "metric") out.push(`${node.label} ${toolDisplayText(evaluate(node.value))}`);
    if (node.kind === "list") {
      const items = node.bind !== undefined ? values[node.bind] : evaluate(node.items);
      if (Array.isArray(items))
        items.forEach((item, index) => out.push(`${toolDisplayText(evaluate(node.text, item, index))} ${node.detail === undefined ? "" : toolDisplayText(evaluate(node.detail, item, index))}`.trim()));
    }
    if (node.kind === "table") {
      const rows = evaluate(node.rows);
      const columns = (node.columns ?? []) as Array<{ label: string; value: unknown }>;
      if (Array.isArray(rows)) rows.forEach((item, index) => out.push(columns.map((column) => toolDisplayText(evaluate(column.value, item, index))).join(" | ")));
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(toolRoot(card));
  return out;
}

const numbersIn = (texts: readonly string[]) =>
  texts.flatMap((text) => [...text.replaceAll(",", "").matchAll(/-?\d+(?:\.\d+)?/gu)].map((match) => Number(match[0])));

const formatDay = (iso: string) => toolDisplayText(evaluateToolExpression(["formatDate", iso], { values: {}, seed: 1 }));

/** Why a card fails a tools check; an empty list means it passes. */
export function gradeToolShape(component: AnswerComponent, check: ToolShapeCheck): string[] {
  if (component.type !== "tool") return ["Not a tool card."];
  const card = component as ToolCard;
  const nodes = components(card);
  const defaults = toolDefaults(card);
  switch (check.shape) {
    case "shoppingList": {
      const list = nodes.find((node) => node.kind === "list" && node.bind !== undefined);
      if (!list) return ["No list bound to a state variable."];
      const reasons: string[] = [];
      if (list.check === undefined) reasons.push("The list has no check field.");
      if (!list.removable) reasons.push("The list's items cannot be removed.");
      const inputs = nodes.filter((node) => node.kind === "input" && node.inputType !== "number" && node.inputType !== "date");
      const buttons = nodes.filter((node) => node.kind === "button");
      const before = Array.isArray(defaults[list.bind!]) ? (defaults[list.bind!] as unknown[]).length : -1;
      const added = inputs.some((input) =>
        buttons.some((button) => {
          const result = runToolActions(card, { ...defaults, [input.bind!]: check.item }, button.actions ?? []);
          if (!result.ok) return false;
          const after = result.values[list.bind!];
          return Array.isArray(after) && after.length === before + 1 && toolDisplayText(after as ToolValue).toLowerCase().includes(check.item.toLowerCase());
        }),
      );
      if (!added) reasons.push(`Typing "${check.item}" and pressing a button does not add it to the list.`);
      return reasons;
    }
    case "dayPlanner": {
      const dateInput = nodes.find((node) => node.kind === "input" && node.inputType === "date");
      if (!dateInput) return ["No date input."];
      const texts = toolRenderedTexts(card, { ...defaults, [dateInput.bind!]: check.start }).join("\n");
      const missing = check.dates.filter((date) => !texts.includes(date) && !texts.includes(formatDay(date)));
      const reasons = missing.length ? [`Starting ${check.start}, the card does not show ${missing.join(", ")}.`] : [];
      const other = toolRenderedTexts(card, { ...defaults, [dateInput.bind!]: "2027-01-10" }).join("\n");
      if (other === texts) reasons.push("Changing the start date changes nothing.");
      return reasons;
    }
    case "amounts": {
      const shown = numbersIn(toolRenderedTexts(card, defaults));
      const missing = check.amounts.filter((amount) => !shown.some((value) => Math.abs(value - amount) <= 0.01));
      const reasons = missing.length ? [`The card does not show ${missing.join(", ")} at its defaults.`] : [];
      const input = nodes.find((node) => (node.kind === "input" || node.kind === "slider") && typeof defaults[node.bind!] === "number" && new RegExp(check.input, "iu").test(node.label ?? ""));
      if (!input) reasons.push(`No number input labelled like ${check.input}.`);
      else {
        const changed = numbersIn(toolRenderedTexts(card, { ...defaults, [input.bind!]: (defaults[input.bind!] as number) + 5 }));
        if (JSON.stringify(changed) === JSON.stringify(shown)) reasons.push(`Changing ${input.label} changes no amount.`);
      }
      return reasons;
    }
    case "timer": {
      const timer = nodes.find((node) => node.kind === "timer" && node.mode === check.mode);
      if (!timer) return [`No ${check.mode} timer.`];
      const reasons: string[] = [];
      for (const key of ["seconds", "work", "rest", "rounds"] as const)
        if (check[key] !== undefined && timer[key] !== check[key]) reasons.push(`The timer's ${key} is ${String(timer[key])}, not ${check[key]}.`);
      return reasons;
    }
  }
}
