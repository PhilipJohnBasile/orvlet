import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronDownIcon, ChevronUpIcon, CodeIcon } from "lucide-react";
import { normalizeAppearancePreferences } from "@orvlet/shared/appearance-preferences";
import { Button } from "@/components/ui/button.js";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import type { Theme } from "@/useTheme.js";
import { useAnswerInteractionOwner, useAnswerInteractionState } from "./InteractiveAnswerState.js";
import { AnswerChecklist, AnswerForm } from "./InteractiveAnswerForms.js";
import { AnswerFollowUpAction } from "./InteractiveAnswerFollowUp.js";
import { AnswerWhatIf } from "./InteractiveAnswerWhatIf.js";
import { AnswerDiagram } from "./InteractiveAnswerDiagram.js";
import { AnswerScene } from "./InteractiveAnswerScene.js";
import { AnswerBoard } from "./InteractiveAnswerBoard.js";
import { AnswerSplit } from "./InteractiveAnswerSplit.js";
import { AnswerLesson } from "./InteractiveAnswerLesson.js";
import { AnswerFlashcards } from "./InteractiveAnswerFlashcards.js";
import { AnswerProducts } from "./InteractiveAnswerProducts.js";
import { AnswerPlaces } from "./InteractiveAnswerPlaces.js";
import { AnswerCareer } from "./InteractiveAnswerCareer.js";
import { AnswerPlan } from "./InteractiveAnswerPlan.js";
import { AnswerTool } from "./InteractiveAnswerTool.js";
import { answerInteractionKey, inheritAnswerInteractions } from "./interactiveAnswerIdentity.js";
import { AnswerCardRefusalFallback, AnswerCardSkeleton, reservedSkeletonHeight } from "./AnswerCardSkeleton.js";
import { recordAnswerCardHeight } from "./answerCardHeights.js";
import { ChartBlock } from "./ChartBlock.js";
import {
  answerInputValues,
  calculatorOutputText,
  parseInteractiveAnswer,
  type AnswerComponent,
  type CalculatorComponent,
} from "./interactiveAnswer.js";
import { useCardRefusalLogStore } from "@/store/cardRefusalLogStore.js";

const fieldClass =
  "w-full min-w-0 rounded-md border border-input-border bg-input px-2 py-1 text-ui-base text-foreground";

function Calculator({ component, stateKey }: { component: CalculatorComponent; stateKey: string }) {
  const prefix = useId();
  const [state, update] = useAnswerInteractionState(stateKey);
  const drafts = state.drafts ?? {};
  const values = answerInputValues(component, drafts);
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {component.inputs.map((field) => (
          <div className="flex min-w-0 flex-col gap-1" key={field.id}>
            <label className="text-ui-caption" htmlFor={`${prefix}-${field.id}`}>
              {field.label}
            </label>
            <input
              id={`${prefix}-${field.id}`}
              type="number"
              className={fieldClass}
              min={field.min}
              max={field.max}
              step={field.step ?? "any"}
              value={drafts[field.id] ?? field.value}
              onChange={(event) =>
                update((current) => ({ ...current, drafts: { ...current.drafts, [field.id]: event.target.value.slice(0, 128) } }))
              }
            />
            <span className="text-ui-xs text-foreground-subtle">
              {field.min} – {field.max}
            </span>
          </div>
        ))}
      </div>
      {!values ? (
        <p className="text-ui-caption text-destructive" role="status">
          Enter a number within each field’s range.
        </p>
      ) : null}
      <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2" aria-live="polite" aria-atomic="true">
        {component.outputs.map((output, index) => (
          <div className="min-w-0 rounded-lg bg-surface p-3" key={index}>
            <dt className="text-ui-caption text-foreground-subtle">{output.label}</dt>
            <dd className="break-words text-ui-xl font-medium" data-answer-output={output.label}>
              {calculatorOutputText(output, values)}
            </dd>
          </div>
        ))}
      </dl>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-ui-xs text-foreground-subtle">
          Calculated locally · values stay in this view
        </span>
        <Button variant="ghost" size="xs" onClick={() => update((current) => ({ ...current, drafts: {} }))}>
          Reset values
        </Button>
      </div>
    </div>
  );
}

function AnswerTable({ component, stateKey }: { component: Extract<AnswerComponent, { type: "table" }>; stateKey: string }) {
  const [state, update] = useAnswerInteractionState(stateKey);
  const sort = state.sort ?? null;
  const rows = useMemo(
    () =>
      sort
        ? component.rows.toSorted((a, b) => {
            const left = a[sort.column],
              right = b[sort.column];
            const delta =
              typeof left === "number" && typeof right === "number"
                ? left - right
                : String(left ?? "").localeCompare(String(right ?? ""), "en", { numeric: true });
            return sort.descending ? -delta : delta;
          })
        : component.rows,
    [component.rows, sort],
  );
  return (
    <div className="max-w-full overflow-x-auto">
      <table className="w-full text-left text-ui-caption">
        <caption className="sr-only">{component.title}</caption>
        <thead>
          <tr>
            {component.columns.map((column, index) => (
              <th
                key={index}
                scope="col"
                className="border-b border-border p-2"
                aria-sort={
                  sort?.column === index ? (sort.descending ? "descending" : "ascending") : "none"
                }
              >
                <button
                  type="button"
                  className="inline-flex items-center gap-1 rounded-sm font-medium"
                  onClick={() =>
                    update((current) => ({ ...current, sort: {
                      column: index,
                      descending: sort?.column === index && !sort.descending,
                    } }))
                  }
                >
                  {column}
                  {sort?.column === index ? (
                    sort.descending ? (
                      <ChevronDownIcon className="size-3" />
                    ) : (
                      <ChevronUpIcon className="size-3" />
                    )
                  ) : null}
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index}>
              {row.map((value, column) => (
                <td className="break-words border-b border-border/50 p-2" key={column}>
                  {value === null ? "—" : String(value)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AnswerQuiz({ component, stateKey }: { component: Extract<AnswerComponent, { type: "quiz" }>; stateKey: string }) {
  const [state, update] = useAnswerInteractionState(stateKey);
  const selected = state.selected ?? null;
  return (
    <div className="flex flex-col gap-3">
      <p className="whitespace-pre-wrap text-ui-base">{component.question}</p>
      <div className="flex flex-wrap gap-2" role="group" aria-label={component.title}>
        {component.options.map((option, index) => (
          <Button
            key={index}
            variant={selected === index ? "secondary" : "outline"}
            size="sm"
            className="h-auto whitespace-normal text-left"
            aria-pressed={selected === index}
            onClick={() => update((current) => ({ ...current, selected: index }))}
          >
            {option}
          </Button>
        ))}
      </div>
      {selected !== null ? (
        <p className="whitespace-pre-wrap text-ui-caption" role="status">
          <strong>{selected === component.answer ? "Correct. " : "Try again. "}</strong>
          {component.explanation}
        </p>
      ) : null}
    </div>
  );
}

const ComponentBody = memo(function ComponentBody({
  component,
  theme,
  stateKey,
}: {
  component: AnswerComponent;
  stateKey: string;
  theme?: Theme;
}) {
  switch (component.type) {
    case "calculator":
      return <Calculator component={component} stateKey={stateKey} />;
    case "table":
      return <AnswerTable component={component} stateKey={stateKey} />;
    case "quiz":
      return <AnswerQuiz component={component} stateKey={stateKey} />;
    case "form":
      return <AnswerForm component={component} stateKey={stateKey} />;
    case "checklist":
      return <AnswerChecklist component={component} stateKey={stateKey} />;
    case "whatif":
      return <AnswerWhatIf component={component} stateKey={stateKey} theme={theme} />;
    case "diagram":
      return <AnswerDiagram component={component} stateKey={stateKey} />;
    case "scene":
      return <AnswerScene component={component} stateKey={stateKey} />;
    case "board":
      return <AnswerBoard component={component} stateKey={stateKey} />;
    case "split":
      return <AnswerSplit component={component} stateKey={stateKey} />;
    case "lesson":
      return <AnswerLesson component={component} stateKey={stateKey} />;
    case "flashcards":
      return <AnswerFlashcards component={component} stateKey={stateKey} />;
    case "products":
      return <AnswerProducts component={component} stateKey={stateKey} />;
    case "places":
      return <AnswerPlaces component={component} stateKey={stateKey} />;
    case "career":
      return <AnswerCareer component={component} />;
    case "plan":
      return <AnswerPlan component={component} />;
    case "tool":
      return <AnswerTool component={component} stateKey={stateKey} theme={theme} />;
    case "chart":
      return <ChartBlock source={JSON.stringify(component.spec)} theme={theme} />;
    case "metrics":
      return (
        <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {component.items.map((item, index) => (
            <div className="min-w-0" key={index}>
              <dt className="text-ui-caption text-foreground-subtle">{item.label}</dt>
              <dd className="break-words text-ui-xl font-medium">{item.value}</dd>
              {item.detail ? (
                <dd className="whitespace-pre-wrap text-ui-caption text-foreground-subtle">
                  {item.detail}
                </dd>
              ) : null}
            </div>
          ))}
        </dl>
      );
    case "comparison":
      return (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {component.options.map((option, index) => (
            <section key={index} className="min-w-0 rounded-lg bg-surface p-3">
              <h4 className="mb-2 break-words text-ui-base font-medium">{option.title}</h4>
              <ul className="list-disc space-y-1 pl-4 text-ui-caption">
                {option.items.map((item, itemIndex) => (
                  <li className="whitespace-pre-wrap break-words" key={itemIndex}>
                    {item}
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      );
    case "steps":
      return (
        <ol className="space-y-3">
          {component.items.map((item, index) => (
            <li className="flex gap-3" key={index}>
              <span className="shrink-0 text-ui-caption text-foreground-subtle">{index + 1}.</span>
              <div className="min-w-0">
                <h4 className="break-words text-ui-base font-medium">{item.title}</h4>
                <p className="whitespace-pre-wrap break-words text-ui-caption text-foreground-subtle">
                  {item.text}
                </p>
              </div>
            </li>
          ))}
        </ol>
      );
  }
});

export function InteractiveAnswerBlock({
  source,
  streaming,
  scopeKey,
  theme,
  collapsedByDefault,
  refusalAttribution,
  inheritFromSource,
}: {
  source: string;
  /** The previous version of a revised card: its components' local values carry over to unchanged controls. */
  inheritFromSource?: string;
  streaming: boolean;
  scopeKey: string;
  theme?: Theme;
  collapsedByDefault?: boolean;
  /** Model/provider to attribute refusals to in the local log (row 1954), when known. */
  refusalAttribution?: { model?: string; profile?: string };
}) {
  const settings = useOptionalSettingsSnapshot();
  const collapsed =
    collapsedByDefault ??
    normalizeAppearancePreferences(settings?.appearancePreferences).interactiveAnswers ===
      "collapsed";
  const [override, setOverride] = useState<{ preference: boolean; expanded: boolean } | null>(null);
  const expanded = override?.preference === collapsed ? override.expanded : !collapsed;
  const parsed = useMemo(() => parseInteractiveAnswer(source, streaming), [source, streaming]);
  const owner = useAnswerInteractionOwner();
  if (owner && inheritFromSource) inheritAnswerInteractions(owner, scopeKey, parsed.components, inheritFromSource);
  // The last type/title seen while streaming sizes the refusal fallback (row 1946).
  const lastHint = useRef(parsed.pendingCard);
  if (parsed.pendingCard) lastHint.current = parsed.pendingCard;
  const refusalHeight = !parsed.pending && parsed.rejections.length > 0 ? reservedSkeletonHeight(lastHint.current?.type) : undefined;
  // Record finished refusals in the local log (row 1954); the store dedupes per source, so
  // re-renders and history remounts never recount the same answer.
  const recordRefusals = useCardRefusalLogStore((state) => state.record);
  const refusalModel = refusalAttribution?.model;
  const refusalProfile = refusalAttribution?.profile;
  useEffect(() => {
    if (streaming || parsed.rejections.length === 0) return;
    recordRefusals({
      scopeKey,
      source,
      model: refusalModel,
      profile: refusalProfile,
      rejections: parsed.rejections,
    });
  }, [streaming, parsed, recordRefusals, scopeKey, source, refusalModel, refusalProfile]);
  return (
    <div
      className="my-3 min-w-0 space-y-3 text-foreground"
      data-testid="interactive-answer"
      aria-busy={streaming}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-ui-xs text-foreground-subtle">Interactive answer</span>
        <Button
          variant="ghost"
          size="xs"
          aria-expanded={expanded}
          onClick={() => setOverride({ preference: collapsed, expanded: !expanded })}
        >
          {expanded ? (
            <ChevronUpIcon className="size-3.5" />
          ) : (
            <ChevronDownIcon className="size-3.5" />
          )}
          {expanded ? "Collapse" : "Open interactive answer"}
        </Button>
      </div>
      {parsed.components.map((component) => {
        const stateKey = answerInteractionKey(scopeKey, component);
        return (
          <section
            key={stateKey}
            ref={(node) => {
              if (node) recordAnswerCardHeight(component.type, node.getBoundingClientRect().height);
            }}
            className="min-w-0 space-y-3 rounded-xl border border-border bg-card p-4"
            data-answer-component={component.type}
            aria-label={component.title}
          >
            <div>
              <h3 className="break-words text-ui-lg font-medium">{component.title}</h3>
              {component.summary ? (
                <p className="mt-1 whitespace-pre-wrap break-words text-ui-caption text-foreground-subtle">
                  {component.summary}
                </p>
              ) : null}
            </div>
            {expanded ? (
              <>
                <ComponentBody component={component} theme={theme} stateKey={stateKey} />
                <AnswerFollowUpAction component={component} stateKey={stateKey} />
              </>
            ) : null}
          </section>
        );
      })}
      {parsed.pending ? <AnswerCardSkeleton hint={parsed.pendingCard} /> : null}
      {parsed.errors.length ? <AnswerCardRefusalFallback errors={parsed.errors} reservedHeight={refusalHeight} /> : null}
      <details className="text-ui-xs text-foreground-subtle">
        <summary className="inline-flex cursor-pointer items-center gap-1 rounded-sm">
          <CodeIcon className="size-3" />
          View structure
        </summary>
        <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-surface p-3 font-mono text-ui-xs">
          {source.slice(0, ANSWER_SOURCE_PREVIEW_CHARS)}
        </pre>
        {source.length > ANSWER_SOURCE_PREVIEW_CHARS ? <p>Source preview truncated.</p> : null}
      </details>
    </div>
  );
}

const ANSWER_SOURCE_PREVIEW_CHARS = 16_000;
