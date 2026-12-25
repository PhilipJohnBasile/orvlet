import { useId } from "react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input, inputVariants } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  fromSelectValue,
  toSelectValue,
} from "@/components/ui/select.js";
import { keepEscapeInControl, LocalActions, useExplicitCopy } from "./InteractiveAnswerForms.js";
import { useAnswerInteractionState, type AnswerInteractionState } from "./InteractiveAnswerState.js";
import {
  answerSplitLines,
  answerSplitResult,
  answerSplitState,
  answerSplitText,
  SPLIT_MAX_AMOUNT,
  SPLIT_MAX_ITEMS,
  SPLIT_MAX_PEOPLE,
  SPLIT_MAX_PERCENT,
  SPLIT_NAME_MAX_CHARS,
  splitNewId,
  type SplitAdjustment,
  type SplitComponent,
  type SplitState,
} from "./interactiveAnswerSplitModel.js";

// Bill splits (specs/intelligent-answers.md, "Bill splits with guest and item lists"). Like forms,
// every control changes only the timeline's answer state; nothing submits, sends or calls anything.

const AMOUNT = /^\d+(?:\.\d{1,2})?$/u;

/** A typed amount, or null when it is not a number with at most two decimals inside 0..max. */
export function parseSplitAmount(text: string, max: number): number | null {
  const trimmed = text.trim();
  if (!AMOUNT.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) && value <= max ? value : null;
}

const maxFor = (entry: SplitAdjustment) => (entry.mode === "percent" ? SPLIT_MAX_PERCENT : SPLIT_MAX_AMOUNT);

function amountText(value: number) {
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0$/u, "");
}

export function AnswerSplit({ component, stateKey }: { component: SplitComponent; stateKey: string }) {
  const prefix = useId();
  const [stored, update] = useAnswerInteractionState(stateKey);
  const { status, copy } = useExplicitCopy();
  const state = answerSplitState(component, stored.split);
  const drafts = stored.drafts ?? {};
  const change = (next: (state: SplitState, current: AnswerInteractionState) => Partial<AnswerInteractionState> & { split: SplitState }) =>
    update((current) => {
      const changed = next(answerSplitState(component, current.split), current);
      return { ...current, ...changed };
    });
  const draftOf = (key: string, value: number) => drafts[key] ?? amountText(value);
  const priceKey = (id: string) => `price:${id}`;
  const invalid = new Set<string>();
  for (const item of state.items)
    if (drafts[priceKey(item.id)] !== undefined && parseSplitAmount(drafts[priceKey(item.id)]!, SPLIT_MAX_AMOUNT) === null)
      invalid.add(priceKey(item.id));
  for (const key of ["tax", "tip"] as const)
    if (drafts[key] !== undefined && parseSplitAmount(drafts[key]!, maxFor(state[key])) === null) invalid.add(key);
  const valid = invalid.size === 0;
  const result = answerSplitResult(state);
  const lines = answerSplitLines(component, state, result);

  const setAmount = (key: string, text: string, max: number, apply: (state: SplitState, value: number) => SplitState) =>
    change((current, whole) => {
      const value = parseSplitAmount(text, max);
      return { split: value === null ? current : apply(current, value), drafts: { ...whole.drafts, [key]: text } };
    });
  const withoutDraft = (whole: AnswerInteractionState, key: string) => {
    const next = { ...whole.drafts };
    delete next[key];
    return next;
  };
  const adjustment = (key: "tax" | "tip", label: string) => {
    const entry = state[key];
    const controlId = `${prefix}-${key}`;
    const error = invalid.has(key);
    const tipPresets = key === "tip" ? (component.tip?.presets ?? [15, 18, 20]) : [];
    return (
      <div className="flex min-w-0 flex-col gap-1" role="group" aria-label={label}>
        <label className="text-ui-caption" htmlFor={controlId}>{label}</label>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Select
            value={toSelectValue(entry.mode)}
            onValueChange={(selected) =>
              change((current, whole) => ({
                split: { ...current, [key]: { mode: fromSelectValue(selected) === "percent" ? "percent" : "amount", value: 0 } },
                drafts: withoutDraft(whole, key),
              }))
            }
          >
            <SelectTrigger aria-label={`${label} as`} className={cn(inputVariants(), "w-auto justify-between pr-6")} onKeyDown={keepEscapeInControl}>
              <SelectValue placeholder="Select a mode" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="amount">Amount</SelectItem>
              <SelectItem value="percent">Percent</SelectItem>
            </SelectContent>
          </Select>
          <Input
            id={controlId}
            inputMode="decimal"
            className="w-28"
            aria-invalid={error}
            value={draftOf(key, entry.value)}
            onKeyDown={keepEscapeInControl}
            onChange={(event) =>
              setAmount(key, event.target.value, maxFor(entry), (current, value) => ({ ...current, [key]: { ...current[key], value } }))
            }
          />
          <span className="text-ui-caption text-foreground-subtle">{entry.mode === "percent" ? "%" : component.currency ?? "$"}</span>
          {tipPresets.map((preset) => (
            <Button
              key={preset}
              type="button"
              size="xs"
              variant={entry.mode === "percent" && entry.value === preset ? "secondary" : "outline"}
              aria-pressed={entry.mode === "percent" && entry.value === preset}
              onClick={() =>
                change((current, whole) => ({
                  split: { ...current, tip: { mode: "percent", value: preset } },
                  drafts: withoutDraft(whole, "tip"),
                }))
              }
            >
              {preset}%
            </Button>
          ))}
        </div>
        {error ? (
          <span className="text-ui-xs text-destructive">
            Enter a number with at most two decimals, up to {entry.mode === "percent" ? "100%" : "1,000,000"}.
          </span>
        ) : null}
      </div>
    );
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <section className="flex min-w-0 flex-col gap-2" aria-labelledby={`${prefix}-guests`}>
        <h4 id={`${prefix}-guests`} className="text-ui-base font-medium">Guests ({state.people.length})</h4>
        <ul className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
          {state.people.map((person, index) => (
            <li key={person.id} className="flex min-w-0 items-center gap-2" data-split-person={person.id}>
              <Input
                aria-label={`Guest ${index + 1} name`}
                maxLength={SPLIT_NAME_MAX_CHARS}
                value={person.name}
                onKeyDown={keepEscapeInControl}
                onChange={(event) =>
                  change((current) => ({
                    split: { ...current, people: current.people.map((entry) => (entry.id === person.id ? { ...entry, name: event.target.value.slice(0, SPLIT_NAME_MAX_CHARS) } : entry)) },
                  }))
                }
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`Remove ${person.name || `guest ${index + 1}`}`}
                disabled={state.people.length <= 1}
                onClick={() =>
                  change((current) => ({
                    split: {
                      ...current,
                      people: current.people.filter((entry) => entry.id !== person.id),
                      items: current.items.map((item) => ({ ...item, shares: item.shares.filter((id) => id !== person.id) })),
                    },
                  }))
                }
              >
                <Trash2Icon />
              </Button>
            </li>
          ))}
        </ul>
        <div>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={state.people.length >= SPLIT_MAX_PEOPLE}
            onClick={() =>
              change((current) => {
                const { id, next } = splitNewId(current, "guest");
                return { split: { ...current, next, people: [...current.people, { id, name: `Guest ${current.people.length + 1}` }] } };
              })
            }
          >
            <PlusIcon />
            Add guest
          </Button>
        </div>
      </section>

      <section className="flex min-w-0 flex-col gap-2" aria-labelledby={`${prefix}-items`}>
        <h4 id={`${prefix}-items`} className="text-ui-base font-medium">Items ({state.items.length})</h4>
        {state.items.length === 0 ? <p className="text-ui-caption text-foreground-subtle">No items yet.</p> : null}
        <ul className="flex min-w-0 flex-col gap-3">
          {state.items.map((item, index) => {
            const key = priceKey(item.id);
            return (
              <li key={item.id} className="flex min-w-0 flex-col gap-2 rounded-lg bg-surface p-3" data-split-item={item.id}>
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <Input
                    aria-label={`Item ${index + 1} name`}
                    className="min-w-0 flex-1"
                    maxLength={SPLIT_NAME_MAX_CHARS}
                    value={item.label}
                    onKeyDown={keepEscapeInControl}
                    onChange={(event) =>
                      change((current) => ({
                        split: { ...current, items: current.items.map((entry) => (entry.id === item.id ? { ...entry, label: event.target.value.slice(0, SPLIT_NAME_MAX_CHARS) } : entry)) },
                      }))
                    }
                  />
                  <span className="text-ui-caption text-foreground-subtle">{component.currency ?? "$"}</span>
                  <Input
                    aria-label={`${item.label || `Item ${index + 1}`} price`}
                    inputMode="decimal"
                    className="w-28"
                    aria-invalid={invalid.has(key)}
                    value={draftOf(key, item.price)}
                    onKeyDown={keepEscapeInControl}
                    onChange={(event) =>
                      setAmount(key, event.target.value, SPLIT_MAX_AMOUNT, (current, price) => ({
                        ...current,
                        items: current.items.map((entry) => (entry.id === item.id ? { ...entry, price } : entry)),
                      }))
                    }
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`Remove ${item.label || `item ${index + 1}`}`}
                    onClick={() =>
                      change((current, whole) => ({
                        split: { ...current, items: current.items.filter((entry) => entry.id !== item.id) },
                        drafts: withoutDraft(whole, key),
                      }))
                    }
                  >
                    <Trash2Icon />
                  </Button>
                </div>
                {invalid.has(key) ? (
                  <span className="text-ui-xs text-destructive">Enter a price with at most two decimals, up to 1,000,000.</span>
                ) : null}
                <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-1" role="group" aria-label={`Who shares ${item.label || `item ${index + 1}`}`}>
                  {state.people.map((person, personIndex) => {
                    const checkboxId = `${prefix}-${item.id}-${person.id}`;
                    return (
                      <div key={person.id} className="flex min-w-0 items-center gap-1.5">
                        <Checkbox
                          id={checkboxId}
                          checked={item.shares.includes(person.id)}
                          onKeyDown={keepEscapeInControl}
                          onCheckedChange={(checked) =>
                            change((current) => ({
                              split: {
                                ...current,
                                items: current.items.map((entry) =>
                                  entry.id !== item.id
                                    ? entry
                                    : { ...entry, shares: checked === true ? [...new Set([...entry.shares, person.id])] : entry.shares.filter((id) => id !== person.id) },
                                ),
                              },
                            }))
                          }
                        />
                        <label htmlFor={checkboxId} className="min-w-0 break-words text-ui-caption">
                          {person.name || `Guest ${personIndex + 1}`}
                        </label>
                      </div>
                    );
                  })}
                </div>
              </li>
            );
          })}
        </ul>
        <div>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={state.items.length >= SPLIT_MAX_ITEMS}
            onClick={() =>
              change((current) => {
                const { id, next } = splitNewId(current, "item");
                return {
                  split: { ...current, next, items: [...current.items, { id, label: `Item ${current.items.length + 1}`, price: 0, shares: current.people.map((person) => person.id) }] },
                };
              })
            }
          >
            <PlusIcon />
            Add item
          </Button>
        </div>
      </section>

      <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
        {adjustment("tax", "Tax")}
        {adjustment("tip", "Tip")}
      </div>

      {valid ? (
        <div className="flex min-w-0 flex-col gap-3" aria-live="polite" aria-atomic="true">
          <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {lines.totals.map((line) => (
              <div key={line.label} className="min-w-0 rounded-lg bg-surface p-3">
                <dt className="text-ui-caption text-foreground-subtle">{line.label}</dt>
                <dd className="break-words text-ui-base font-medium tabular-nums" data-split-total={line.label.split(" ")[0]}>{line.value}</dd>
              </div>
            ))}
          </dl>
          {result.unassigned.length ? (
            <p className="text-ui-caption text-foreground-subtle" data-split-unassigned="">
              No one is checked for {result.unassigned.join(", ")}; it is split evenly between everyone.
            </p>
          ) : null}
          <ul className="grid min-w-0 grid-cols-1 gap-1 sm:grid-cols-2" aria-label="Each guest pays">
            {lines.shares.map((line) => (
              <li key={line.id} className="flex min-w-0 justify-between gap-2 text-ui-base" data-split-share={line.id}>
                <span className="min-w-0 break-words">{line.label}</span>
                <span className="font-medium tabular-nums">{line.value}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="text-ui-caption text-destructive" aria-live="polite" data-split-invalid="">
          Fix the highlighted amounts to see the split.
        </p>
      )}
      <LocalActions
        note="Changes stay in this view · nothing is sent"
        status={status}
        resetLabel="Reset split"
        onReset={() => update((current) => ({ ...current, split: undefined, drafts: {} }))}
        copyLabel="Copy split"
        copyDisabled={!valid}
        onCopy={() => void copy(answerSplitText(component, state))}
      />
    </div>
  );
}
