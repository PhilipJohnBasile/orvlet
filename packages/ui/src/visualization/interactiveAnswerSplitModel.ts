import { z } from "zod";
import {
  answerComponentBase,
  answerId,
  answerLabel,
  singleLineAnswerText,
} from "./interactiveAnswerPrimitives.js";

// Bill splitting with guest and item repeaters (specs/intelligent-answers.md, "Bill splits with
// guest and item lists", row 1470). All money is whole cents; every share is derived from the one
// validated state, and the shares always add up to the total exactly.

export const SPLIT_MAX_PEOPLE = 20;
export const SPLIT_MAX_ITEMS = 40;
export const SPLIT_NAME_MAX_CHARS = 60;
/** The largest price, tax or tip amount, so cent arithmetic stays exact. */
export const SPLIT_MAX_AMOUNT = 1_000_000;
export const SPLIT_MAX_PERCENT = 100;

const money = z.number().finite().min(0).max(SPLIT_MAX_AMOUNT);
const adjustment = z.strictObject({
  mode: z.enum(["amount", "percent"]),
  value: z.number().finite().min(0),
  presets: z.array(z.number().finite().min(0).max(SPLIT_MAX_PERCENT)).max(6).optional(),
});

export const splitComponentSchema = z
  .strictObject({
    ...answerComponentBase,
    type: z.literal("split"),
    currency: z.string().trim().min(1).max(4).optional(),
    people: z.array(z.strictObject({ id: answerId, name: answerLabel })).min(1).max(SPLIT_MAX_PEOPLE),
    items: z
      .array(
        z.strictObject({
          id: answerId,
          label: answerLabel,
          price: money,
          /** Who shares this item; omitted means everyone. */
          shares: z.array(answerId).max(SPLIT_MAX_PEOPLE).optional(),
        }),
      )
      .max(SPLIT_MAX_ITEMS),
    /** Tax as an amount or a percent of the items. */
    tax: adjustment.optional(),
    /** Tip as a percent of the items (before tax) or an amount; presets are percents. */
    tip: adjustment.optional(),
  })
  .superRefine((value, context) => {
    const issue = (path: Array<string | number>, message: string) => context.addIssue({ code: "custom", path, message });
    const people = new Set<string>();
    value.people.forEach((person, index) => {
      if (people.has(person.id)) issue(["people", index, "id"], "Duplicate person ID.");
      people.add(person.id);
    });
    const items = new Set<string>();
    value.items.forEach((item, index) => {
      if (items.has(item.id) || people.has(item.id)) issue(["items", index, "id"], "Duplicate item ID.");
      items.add(item.id);
      if (item.shares && (new Set(item.shares).size !== item.shares.length || item.shares.some((id) => !people.has(id))))
        issue(["items", index, "shares"], "Shares name existing, distinct people.");
    });
    for (const key of ["tax", "tip"] as const) {
      const entry = value[key];
      if (entry && entry.value > (entry.mode === "percent" ? SPLIT_MAX_PERCENT : SPLIT_MAX_AMOUNT))
        issue([key, "value"], "Percent is at most 100 and amounts at most 1,000,000.");
    }
  });

export type SplitComponent = z.infer<typeof splitComponentSchema>;
export interface SplitPerson { id: string; name: string }
export interface SplitItem { id: string; label: string; price: number; shares: string[] }
export interface SplitAdjustment { mode: "amount" | "percent"; value: number }
export interface SplitState {
  people: SplitPerson[];
  items: SplitItem[];
  tax: SplitAdjustment;
  tip: SplitAdjustment;
  /** The next generated ID number for added people and items. */
  next: number;
}

const ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const cleanName = (value: unknown) =>
  typeof value === "string" ? singleLineAnswerText(value).slice(0, SPLIT_NAME_MAX_CHARS) : null;
const cleanAmount = (value: unknown, max: number) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max ? Math.round(value * 100) / 100 : null;

function cleanAdjustment(value: unknown, fallback: SplitAdjustment): SplitAdjustment {
  if (!isRecord(value) || (value.mode !== "amount" && value.mode !== "percent")) return fallback;
  const amount = cleanAmount(value.value, value.mode === "percent" ? SPLIT_MAX_PERCENT : SPLIT_MAX_AMOUNT);
  return amount === null ? fallback : { mode: value.mode, value: amount };
}

/** The record's own starting state. */
export function splitDefaultState(component: SplitComponent): SplitState {
  const everyone = component.people.map((person) => person.id);
  return {
    people: component.people.map((person) => ({ ...person })),
    items: component.items.map((item) => ({
      id: item.id,
      label: item.label,
      price: Math.round(item.price * 100) / 100,
      shares: item.shares ? [...item.shares] : [...everyone],
    })),
    tax: { mode: component.tax?.mode ?? "amount", value: component.tax?.value ?? 0 },
    tip: { mode: component.tip?.mode ?? "percent", value: component.tip?.value ?? 0 },
    next: 1,
  };
}

/**
 * The stored state, re-validated: bounded lists, unique well-formed IDs, clean names and amounts,
 * and item shares that name only people who still exist (so removing a guest can leave no stale
 * allocation). Anything unusable falls back to the record's defaults.
 */
export function answerSplitState(component: SplitComponent, stored?: unknown): SplitState {
  const defaults = splitDefaultState(component);
  if (!isRecord(stored)) return defaults;
  const ids = new Set<string>();
  const people: SplitPerson[] = [];
  if (Array.isArray(stored.people)) {
    for (const raw of stored.people.slice(0, SPLIT_MAX_PEOPLE)) {
      if (!isRecord(raw) || typeof raw.id !== "string" || !ID.test(raw.id) || ids.has(raw.id)) continue;
      const name = cleanName(raw.name);
      if (name === null) continue;
      ids.add(raw.id);
      people.push({ id: raw.id, name });
    }
  }
  if (people.length === 0) return defaults;
  const present = new Set(people.map((person) => person.id));
  const items: SplitItem[] = [];
  if (Array.isArray(stored.items)) {
    for (const raw of stored.items.slice(0, SPLIT_MAX_ITEMS)) {
      if (!isRecord(raw) || typeof raw.id !== "string" || !ID.test(raw.id) || ids.has(raw.id)) continue;
      const label = cleanName(raw.label);
      const price = cleanAmount(raw.price, SPLIT_MAX_AMOUNT);
      if (label === null || price === null) continue;
      ids.add(raw.id);
      const shares = Array.isArray(raw.shares)
        ? [...new Set(raw.shares.filter((id): id is string => typeof id === "string" && present.has(id)))]
        : [];
      items.push({ id: raw.id, label, price, shares });
    }
  }
  const next = typeof stored.next === "number" && Number.isSafeInteger(stored.next) && stored.next > 0 ? stored.next : 1;
  return { people, items, tax: cleanAdjustment(stored.tax, defaults.tax), tip: cleanAdjustment(stored.tip, defaults.tip), next };
}

/** A fresh ID for an added person or item that no current entry uses. */
export function splitNewId(state: SplitState, prefix: "guest" | "item"): { id: string; next: number } {
  const used = new Set([...state.people.map((person) => person.id), ...state.items.map((item) => item.id)]);
  let next = state.next;
  while (used.has(`${prefix}${next}`)) next++;
  return { id: `${prefix}${next}`, next: next + 1 };
}

/**
 * Splits `total` cents into whole-cent parts in proportion to `weights` (largest remainder, ties in
 * order), so the parts always add up to `total`. Zero weights split it evenly.
 */
export function allocateCents(total: number, weights: readonly number[]): number[] {
  if (weights.length === 0) return [];
  const sum = weights.reduce((a, b) => a + b, 0);
  const basis = sum > 0 ? weights : weights.map(() => 1);
  const basisSum = sum > 0 ? sum : weights.length;
  const exact = basis.map((weight) => (total * weight) / basisSum);
  const parts = exact.map(Math.floor);
  let left = total - parts.reduce((a, b) => a + b, 0);
  const order = exact
    .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index);
  for (const { index } of order) {
    if (left <= 0) break;
    parts[index]! += 1;
    left--;
  }
  return parts;
}

const cents = (amount: number) => Math.round(amount * 100);

export interface SplitResult {
  itemsCents: number;
  taxCents: number;
  tipCents: number;
  totalCents: number;
  /** Items no one is checked for; they are split evenly between everyone. */
  unassigned: string[];
  shares: Array<{ person: SplitPerson; itemsCents: number; shareCents: number }>;
}

export function answerSplitResult(state: SplitState): SplitResult {
  const index = new Map(state.people.map((person, position) => [person.id, position]));
  const food = state.people.map(() => 0);
  const unassigned: string[] = [];
  let itemsCents = 0;
  for (const item of state.items) {
    const price = cents(item.price);
    itemsCents += price;
    const sharers = item.shares.filter((id) => index.has(id));
    if (sharers.length === 0) unassigned.push(item.label);
    const targets = sharers.length ? sharers.map((id) => index.get(id)!) : state.people.map((_, position) => position);
    allocateCents(price, targets.map(() => 1)).forEach((part, position) => {
      food[targets[position]!]! += part;
    });
  }
  const adjustmentCents = (entry: SplitAdjustment) =>
    entry.mode === "amount" ? cents(entry.value) : Math.round((itemsCents * entry.value) / 100);
  const taxCents = adjustmentCents(state.tax);
  const tipCents = adjustmentCents(state.tip);
  const extra = allocateCents(taxCents + tipCents, food);
  return {
    itemsCents,
    taxCents,
    tipCents,
    totalCents: itemsCents + taxCents + tipCents,
    unassigned,
    shares: state.people.map((person, position) => ({
      person,
      itemsCents: food[position]!,
      shareCents: food[position]! + extra[position]!,
    })),
  };
}

export function formatSplitMoney(component: SplitComponent, amountCents: number): string {
  const value = (amountCents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${component.currency ?? "$"}${value}`;
}

function adjustmentLabel(name: string, entry: SplitAdjustment) {
  return entry.mode === "percent" ? `${name} (${entry.value.toLocaleString("en-US", { maximumFractionDigits: 2 })}%)` : name;
}

/** The result lines the card shows and Copy split writes, in order. */
export function answerSplitLines(component: SplitComponent, state: SplitState, result = answerSplitResult(state)) {
  const money = (value: number) => formatSplitMoney(component, value);
  return {
    totals: [
      { label: "Items", value: money(result.itemsCents) },
      { label: adjustmentLabel("Tax", state.tax), value: money(result.taxCents) },
      { label: adjustmentLabel("Tip", state.tip), value: money(result.tipCents) },
      { label: "Total", value: money(result.totalCents) },
    ],
    shares: result.shares.map((share) => ({ id: share.person.id, label: share.person.name || "Unnamed guest", value: money(share.shareCents) })),
  };
}

/** What Copy split writes: the title, the totals, then one line per guest. */
export function answerSplitText(component: SplitComponent, state: SplitState): string {
  const result = answerSplitResult(state);
  const lines = answerSplitLines(component, state, result);
  return [
    component.title,
    ...lines.totals.map((line) => `${line.label}: ${line.value}`),
    ...(result.unassigned.length ? [`Split evenly (no one checked): ${result.unassigned.join(", ")}`] : []),
    "",
    ...lines.shares.map((line) => `- ${line.label}: ${line.value}`),
  ].join("\n");
}
