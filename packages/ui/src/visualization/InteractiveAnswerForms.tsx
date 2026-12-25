import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { CopyIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input, inputVariants } from "@/components/ui/input.js";
import { Progress } from "@/components/ui/progress.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  fromSelectValue,
  toSelectValue,
} from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { Textarea } from "@/components/ui/textarea.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { useAnswerInteractionState } from "./InteractiveAnswerState.js";
import {
  answerChecklistChecked,
  answerChecklistProgress,
  answerChecklistText,
  answerFormResult,
  answerFormResultText,
  answerFormValues,
  answerOptionLabel,
  checklistCountText,
  FORM_TEXT_MAX_CHARS,
  formatRangeValue,
  snapRangeValue,
  type ChecklistComponent,
  type FormComponent,
  type FormField,
  type FormValue,
} from "./interactiveAnswerFormModel.js";

// Answer forms and checklists (specs/intelligent-answers.md, "Forms, checklists and explicit local
// actions"). Controls change only the timeline's answer state. There is deliberately no <form>
// element: Enter never submits, and nothing here starts a model, tool, network or conversation call.

const COPY_STATUS_MS = 4_000;
type CopyStatus = { tone: "success" | "error"; message: string } | null;

/**
 * Escape in an answer control belongs to that control. Marking it handled keeps the conversation
 * pane's Escape-to-stop shortcut (which skips handled events) from stopping a streaming answer
 * while someone edits its card.
 */
export function keepEscapeInControl(event: KeyboardEvent) {
  if (event.key === "Escape") event.preventDefault();
}

/** Copies only from the explicit click that calls it, through the platform's explicit-copy operation. */
export function useExplicitCopy() {
  const platform = useOptionalPlatform();
  const [status, setStatus] = useState<CopyStatus>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const show = useCallback((next: CopyStatus) => {
    clearTimeout(timer.current);
    setStatus(next);
    timer.current = setTimeout(() => setStatus(null), COPY_STATUS_MS);
  }, []);
  const copy = useCallback(
    async (text: string) => {
      if (!platform?.writeClipboardText) {
        show({ tone: "error", message: "Copying is not available in this window." });
        return;
      }
      try {
        await platform.writeClipboardText(text);
        show({ tone: "success", message: "Copied." });
      } catch (error) {
        logger.warn("[interactive-answer] copying failed", { error: String(error) });
        show({ tone: "error", message: "Copying failed." });
      }
    },
    [platform, show],
  );
  return { status, copy };
}

export function LocalActions({
  note,
  status,
  resetLabel,
  onReset,
  copyLabel,
  onCopy,
  copyDisabled = false,
}: {
  note: string;
  status: CopyStatus;
  resetLabel: string;
  onReset: () => void;
  copyLabel: string;
  onCopy: () => void;
  copyDisabled?: boolean;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-ui-xs text-foreground-subtle">{note}</span>
      <div className="flex flex-wrap items-center gap-2">
        <span
          role="status"
          data-answer-copy-status={status?.tone ?? ""}
          className={cn(
            "text-ui-xs",
            status?.tone === "error" ? "text-destructive" : "text-foreground-subtle",
          )}
        >
          {status?.message ?? ""}
        </span>
        <Button type="button" variant="ghost" size="xs" onClick={onReset}>
          {resetLabel}
        </Button>
        <Button type="button" variant="outline" size="xs" disabled={copyDisabled} onClick={onCopy}>
          <CopyIcon />
          {copyLabel}
        </Button>
      </div>
    </div>
  );
}

/** One labelled form control; what-if cards reuse it for their numeric inputs. */
export function FormFieldControl({
  field,
  value,
  controlId,
  onChange,
}: {
  field: FormField;
  value: FormValue;
  controlId: string;
  onChange: (value: FormValue) => void;
}) {
  const label = (
    <label className="text-ui-caption" htmlFor={controlId}>
      {field.label}
    </label>
  );
  switch (field.kind) {
    case "select":
      return (
        <div className="flex min-w-0 flex-col gap-1">
          {label}
          <Select value={toSelectValue(String(value))} onValueChange={(selected) => onChange(fromSelectValue(selected))}>
            <SelectTrigger id={controlId} className={cn(inputVariants(), "justify-between pr-6")} onKeyDown={keepEscapeInControl}>
              <SelectValue placeholder="Select an option" />
            </SelectTrigger>
            <SelectContent>
              {field.options.map((option) => {
                const optionLabel = answerOptionLabel(option);
                return (
                  <SelectItem key={optionLabel} value={toSelectValue(optionLabel)}>
                    {optionLabel}
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>
        </div>
      );
    case "text": {
      const maxLength = field.maxLength ?? FORM_TEXT_MAX_CHARS;
      const shared = {
        id: controlId,
        maxLength,
        placeholder: field.placeholder,
        value: String(value),
        onKeyDown: keepEscapeInControl,
      };
      return (
        <div className={cn("flex min-w-0 flex-col gap-1", field.multiline && "sm:col-span-2")}>
          {label}
          {field.multiline ? (
            <Textarea {...shared} onChange={(event) => onChange(event.target.value.slice(0, maxLength))} />
          ) : (
            <Input {...shared} onChange={(event) => onChange(event.target.value.slice(0, maxLength))} />
          )}
        </div>
      );
    }
    case "range": {
      const current = typeof value === "number" ? value : field.min;
      const shown = formatRangeValue(field, current);
      return (
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex items-baseline justify-between gap-2">
            {label}
            <output htmlFor={controlId} className="text-ui-caption font-medium tabular-nums">
              {shown}
            </output>
          </div>
          <input
            id={controlId}
            type="range"
            className="h-5 w-full accent-primary"
            min={field.min}
            max={field.max}
            step={field.step ?? "any"}
            value={current}
            aria-valuetext={shown}
            onKeyDown={keepEscapeInControl}
            onChange={(event) => {
              const next = snapRangeValue(field, Number(event.target.value));
              if (next !== null) onChange(next);
            }}
          />
          <span className="text-ui-xs text-foreground-subtle">
            {formatRangeValue(field, field.min)} – {formatRangeValue(field, field.max)}
          </span>
        </div>
      );
    }
    case "toggle":
      return (
        <div className="flex min-w-0 items-center justify-between gap-3 sm:self-end">
          {label}
          <Switch
            id={controlId}
            checked={value === true}
            onKeyDown={keepEscapeInControl}
            onCheckedChange={(checked) => onChange(checked === true)}
          />
        </div>
      );
  }
}

export function AnswerForm({ component, stateKey }: { component: FormComponent; stateKey: string }) {
  const prefix = useId();
  const [state, update] = useAnswerInteractionState(stateKey);
  const { status, copy } = useExplicitCopy();
  const values = answerFormValues(component, state.values);
  const lines = answerFormResult(component, values);
  return (
    <div className="flex flex-col gap-4">
      <div
        className="grid grid-cols-1 gap-3 sm:grid-cols-2"
        role="group"
        aria-label={`${component.title} choices`}
      >
        {component.fields.map((field) => (
          <FormFieldControl
            key={field.id}
            field={field}
            value={values[field.id]!}
            controlId={`${prefix}-${field.id}`}
            onChange={(value) =>
              update((current) => ({ ...current, values: { ...current.values, [field.id]: value } }))
            }
          />
        ))}
      </div>
      {lines.length ? (
        <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2" aria-live="polite" aria-atomic="true">
          {lines.map((line, index) => (
            <div className="min-w-0 rounded-lg bg-surface p-3" key={`${index}:${line.label}`}>
              <dt className="text-ui-caption text-foreground-subtle">{line.label}</dt>
              <dd
                className={cn(
                  "whitespace-pre-wrap break-words text-ui-base font-medium",
                  !line.available && "text-foreground-subtle",
                )}
                data-answer-output={line.label}
              >
                {line.value}
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="text-ui-caption text-foreground-subtle" aria-live="polite">
          No result applies to these choices.
        </p>
      )}
      <LocalActions
        note="Changes stay in this view · nothing is sent"
        status={status}
        resetLabel="Reset choices"
        onReset={() => update((current) => ({ ...current, values: {} }))}
        copyLabel="Copy result"
        copyDisabled={lines.length === 0}
        onCopy={() => void copy(answerFormResultText(component, lines))}
      />
    </div>
  );
}

export function AnswerChecklist({
  component,
  stateKey,
}: {
  component: ChecklistComponent;
  stateKey: string;
}) {
  const prefix = useId();
  const [state, update] = useAnswerInteractionState(stateKey);
  const { status, copy } = useExplicitCopy();
  const checked = answerChecklistChecked(component, state.checked);
  const progress = answerChecklistProgress(component, checked);
  const countText = checklistCountText(progress.done, progress.total);
  const percent = progress.total ? Math.round((progress.done / progress.total) * 100) : 0;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <span className="text-ui-caption font-medium" aria-live="polite" data-answer-checklist-count="">
          {countText}
        </span>
        {/* The shared Progress does not forward its value to the primitive, so state it here. */}
        <Progress
          value={percent}
          aria-label={`${component.title} completion`}
          aria-valuenow={percent}
          aria-valuetext={countText}
        />
      </div>
      {progress.groups.map((group) => (
        <section
          key={group.name ?? ""}
          className="flex min-w-0 flex-col gap-2"
          aria-label={group.name ?? undefined}
        >
          {group.name !== null ? (
            <h4 className="flex items-baseline justify-between gap-2 text-ui-base font-medium">
              <span className="min-w-0 break-words">{group.name}</span>
              <span className="shrink-0 text-ui-xs font-normal text-foreground-subtle" data-answer-group-count="">
                {checklistCountText(group.done, group.total)}
              </span>
            </h4>
          ) : null}
          <ul className="flex flex-col gap-2">
            {group.items.map((item) => {
              const controlId = `${prefix}-${item.id}`;
              const done = checked[item.id] === true;
              return (
                <li key={item.id} className="flex items-start gap-2">
                  <Checkbox
                    id={controlId}
                    className="mt-0.5"
                    checked={done}
                    onKeyDown={keepEscapeInControl}
                    onCheckedChange={(next) =>
                      update((current) => ({
                        ...current,
                        checked: { ...current.checked, [item.id]: next === true },
                      }))
                    }
                  />
                  <div className="min-w-0">
                    <label
                      htmlFor={controlId}
                      className={cn(
                        "break-words text-ui-base",
                        done && "text-foreground-subtle line-through",
                      )}
                    >
                      {item.label}
                    </label>
                    {item.detail ? (
                      <p className="whitespace-pre-wrap break-words text-ui-caption text-foreground-subtle">
                        {item.detail}
                      </p>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
      <LocalActions
        note="Checks stay in this view · nothing is sent"
        status={status}
        resetLabel="Reset checklist"
        onReset={() => update((current) => ({ ...current, checked: {} }))}
        copyLabel="Copy checklist"
        onCopy={() => void copy(answerChecklistText(component, checked))}
      />
    </div>
  );
}
