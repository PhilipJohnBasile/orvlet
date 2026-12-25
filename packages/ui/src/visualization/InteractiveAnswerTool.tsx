import { useCallback, useContext, useId, useMemo, useState, type ReactNode } from "react";
import { XIcon } from "lucide-react";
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
import { Switch } from "@/components/ui/switch.js";
import { logger } from "@/logger.js";
import type { Theme } from "@/useTheme.js";
import { ChartBlock } from "./ChartBlock.js";
import { useHtmlWidgetScope } from "./HtmlWidgetBlock.js";
import { keepEscapeInControl, useExplicitCopy } from "./InteractiveAnswerForms.js";
import { AnswerFollowUpTargetContext, ANSWER_FOLLOW_UP_MESSAGES } from "./InteractiveAnswerFollowUp.js";
import { useAnswerInteractionState } from "./InteractiveAnswerState.js";
import { ToolCelebration, ToolTimer } from "./InteractiveAnswerToolTimer.js";
import { usePluginAnswerFunctions } from "./usePluginAnswerFunctions.js";
import {
  evaluateToolExpression,
  runToolActions,
  toolDisplayText,
  toolRoot,
  toolScope,
  toolValues,
  type ToolAction,
  type ToolCard,
  type ToolComponent,
  type ToolTimerState,
  type ToolValue,
} from "./interactiveAnswerToolModel.js";

// Composable answer tools (specs/answer-tools.md): the model's component tree drawn with Orvlet's own
// primitives over state held in the answer interaction owner. Expressions are data evaluated by the
// bounded library; nothing here fetches, sends or runs model-authored code.

export interface ToolInteraction {
  values?: Record<string, unknown>;
  /** Number input text while it is not yet a number, by bound variable. */
  drafts?: Record<string, string>;
  timers?: Record<string, ToolTimerState>;
}

type Row = { item: ToolValue; index: number } | null;

const TEXT_STYLES = {
  body: "text-ui-base",
  heading: "text-ui-lg font-medium",
  muted: "text-ui-caption text-foreground-subtle",
  strong: "text-ui-base font-medium",
} as const;

export function AnswerTool({ component, stateKey, theme }: { component: ToolCard; stateKey: string; theme?: Theme }) {
  const prefix = useId();
  const pluginFunctions = usePluginAnswerFunctions();
  const [state, update] = useAnswerInteractionState(stateKey);
  const tool = (state.tool ?? {}) as ToolInteraction;
  const values = useMemo(() => toolValues(component, tool.values), [component, tool.values]);
  const { status: copyStatus, copy } = useExplicitCopy();
  const target = useContext(AnswerFollowUpTargetContext);
  const scope = useHtmlWidgetScope();
  const [notice, setNotice] = useState<{ tone: "error" | "info"; text: string } | null>(null);
  const patch = useCallback(
    (change: (current: ToolInteraction) => ToolInteraction) =>
      update((current) => ({ ...current, tool: change((current.tool ?? {}) as ToolInteraction) })),
    [update],
  );
  const setValue = (name: string, value: ToolValue) => patch((current) => ({ ...current, values: { ...toolValues(component, current.values), [name]: value } }));
  const run = useCallback(
    (actions: readonly ToolAction[]) => {
      let outcome: ReturnType<typeof runToolActions> | null = null;      patch((current) => {
        outcome = runToolActions(component, toolValues(component, current.values), actions, pluginFunctions);
        return outcome.ok ? { ...current, values: outcome.values, drafts: {} } : current;
      });
      const result = outcome as ReturnType<typeof runToolActions> | null;
      if (!result) return;
      if (!result.ok) {
        setNotice({ tone: "error", text: result.reason });
        return;
      }
      setNotice(null);
      for (const effect of result.effects) {
        if ("copy" in effect) void copy(effect.copy);
        else if (!target || !scope?.responseKey) setNotice({ tone: "error", text: ANSWER_FOLLOW_UP_MESSAGES.unavailable });
        else
          void target
            .prepare({ workspaceKey: scope.workspaceKey, sessionId: scope.taskId, responseKey: scope.responseKey, componentId: component.id, text: effect.followUp })
            .then((placed) => setNotice({ tone: placed === "placed" ? "info" : "error", text: ANSWER_FOLLOW_UP_MESSAGES[placed] }))
            .catch((error: unknown) => {
              // The draft may hold private choices; it is never logged.
              logger.warn("[interactive-answer] preparing a tool follow-up failed", { error: String(error) });
              setNotice({ tone: "error", text: ANSWER_FOLLOW_UP_MESSAGES.unavailable });
            });
      }
    },
    [component, copy, patch, scope, target, pluginFunctions],
  );
  const evaluate = (expression: unknown, row: Row = null) =>
    evaluateToolExpression(expression, toolScope(component, values, row?.item, row?.index, pluginFunctions));

  const render = (node: ToolComponent, path: string, row: Row = null): ReactNode => {
    // A celebration's `when` is its trigger: it stays mounted so it can see the change to true.
    if (node.when !== undefined && node.kind !== "celebrate") {
      const shown = evaluate(node.when, row);
      if (!(shown === true || (typeof shown === "number" && shown !== 0))) return null;
    }
    const id = `${prefix}-${path}`;
    const kids = () => (node.children ?? []).map((child, index) => <ToolNode key={index}>{render(child, `${path}.${index}`, row)}</ToolNode>);
    switch (node.kind) {
      case "stack":
        return <div className="flex min-w-0 flex-col gap-3">{kids()}</div>;
      case "row":
        return <div className="flex min-w-0 flex-wrap items-end gap-2">{kids()}</div>;
      case "grid":
        return <div className={cn("grid min-w-0 grid-cols-1 gap-3", node.columns === 2 && "sm:grid-cols-2", node.columns === 3 && "sm:grid-cols-3", node.columns === 4 && "sm:grid-cols-2 md:grid-cols-4")}>{kids()}</div>;
      case "card":
        return (
          <section className="flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-card p-3" aria-label={node.title}>
            {node.title ? <h4 className="text-ui-base font-medium">{node.title}</h4> : null}
            {kids()}
          </section>
        );
      case "text":
        return <p className={cn("whitespace-pre-wrap break-words", TEXT_STYLES[node.style ?? "body"])}>{toolDisplayText(evaluate(node.text, row))}</p>;
      case "metric":
        return (
          <div className="min-w-0 rounded-lg bg-surface p-3" aria-live="polite" aria-atomic="true">
            <div className="text-ui-caption text-foreground-subtle">{node.label}</div>
            <div className="break-words text-ui-xl font-medium" data-answer-tool-metric={node.label}>{toolDisplayText(evaluate(node.value, row))}</div>
          </div>
        );
      case "divider":
        return <hr className="border-border" />;
      case "input": {
        const bound = node.bind!;
        const number = node.inputType === "number";
        const shown = number ? (tool.drafts?.[bound] ?? String(values[bound] ?? "")) : String(values[bound] ?? "");
        return (
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <label className="text-ui-caption" htmlFor={id}>{node.label}</label>
            <Input
              id={id}
              type={number ? "number" : node.inputType === "date" ? "date" : "text"}
              value={shown}
              placeholder={node.placeholder}
              maxLength={number ? undefined : 2_000}
              onKeyDown={keepEscapeInControl}
              onChange={(event) => {
                const text = event.target.value.slice(0, 2_000);
                if (!number) return setValue(bound, text);
                const parsed = text.trim() ? Number(text) : NaN;
                patch((current) => ({
                  ...current,
                  drafts: { ...current.drafts, [bound]: text.slice(0, 64) },
                  ...(Number.isFinite(parsed) ? { values: { ...toolValues(component, current.values), [bound]: parsed } } : {}),
                }));
              }}
            />
          </div>
        );
      }
      case "select":
        return (
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <label className="text-ui-caption" htmlFor={id}>{node.label}</label>
            <Select value={toSelectValue(String(values[node.bind!] ?? ""))} onValueChange={(selected) => setValue(node.bind!, fromSelectValue(selected))}>
              <SelectTrigger id={id} className={cn(inputVariants(), "justify-between pr-6")} onKeyDown={keepEscapeInControl}>
                <SelectValue placeholder="Choose…" />
              </SelectTrigger>
              <SelectContent>
                {!node.options!.includes(String(values[node.bind!] ?? "")) ? <SelectItem value={toSelectValue(String(values[node.bind!] ?? ""))}>{String(values[node.bind!] ?? "") || "Choose…"}</SelectItem> : null}
                {node.options!.map((option) => <SelectItem key={option} value={toSelectValue(option)}>{option}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        );
      case "toggle":
        return (
          <div className="flex min-w-0 items-center justify-between gap-3">
            <label className="text-ui-caption" htmlFor={id}>{node.label}</label>
            <Switch id={id} checked={values[node.bind!] === true} onKeyDown={keepEscapeInControl} onCheckedChange={(checked) => setValue(node.bind!, checked === true)} />
          </div>
        );
      case "slider": {
        const current = typeof values[node.bind!] === "number" ? (values[node.bind!] as number) : node.min!;
        return (
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex items-baseline justify-between gap-2">
              <label className="text-ui-caption" htmlFor={id}>{node.label}</label>
              <output htmlFor={id} className="text-ui-caption font-medium tabular-nums">{toolDisplayText(current)}</output>
            </div>
            <input
              id={id}
              type="range"
              className="h-5 w-full accent-primary"
              min={node.min}
              max={node.max}
              step={node.step ?? "any"}
              value={current}
              onKeyDown={keepEscapeInControl}
              onChange={(event) => {
                const raw = Number(event.target.value);
                const step = node.step;
                const snapped = step ? node.min! + Math.round((raw - node.min!) / step) * step : raw;
                const bounded = Math.min(node.max!, Math.max(node.min!, Number(snapped.toFixed(10))));
                if (Number.isFinite(bounded)) setValue(node.bind!, bounded);
              }}
            />
          </div>
        );
      }
      case "button":
        return (
          <Button type="button" size="sm" variant={node.variant === "primary" ? "default" : "outline"} onClick={() => run(node.actions!)}>
            {node.label}
          </Button>
        );
      case "list": {
        const source = node.bind !== undefined ? values[node.bind] : evaluate(node.items, row);
        if (!Array.isArray(source)) return <p className="text-ui-caption text-foreground-subtle">This list is unavailable for these values.</p>;
        if (!source.length) return <p className="text-ui-caption text-foreground-subtle">{node.empty ?? "Nothing here yet."}</p>;
        return (
          <ul className="flex min-w-0 flex-col gap-1" aria-label={node.bind ?? "List"}>
            {source.map((item, index) => {
              const itemRow = { item, index };
              const label = toolDisplayText(evaluate(node.text, itemRow));
              const checked = node.check !== undefined && typeof item === "object" && item !== null && (item as Record<string, unknown>)[node.check] === true;
              return (
                <li key={index} className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1 hover:bg-hover" data-answer-tool-item={label}>
                  {node.check !== undefined && node.bind !== undefined ? (
                    <Checkbox
                      id={`${id}-${index}`}
                      checked={checked}
                      onKeyDown={keepEscapeInControl}
                      onCheckedChange={() => {
                        const next = evaluateToolExpression(["toggle", `$${node.bind}`, index, node.check!], toolScope(component, values));
                        if (Array.isArray(next)) setValue(node.bind!, next);
                      }}
                    />
                  ) : null}
                  <label htmlFor={`${id}-${index}`} className={cn("min-w-0 flex-1 break-words text-ui-base", checked && "text-foreground-subtle line-through")}>
                    {label}
                    {node.detail !== undefined ? <span className="block text-ui-caption text-foreground-subtle">{toolDisplayText(evaluate(node.detail, itemRow))}</span> : null}
                  </label>
                  {node.removable && node.bind !== undefined ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`Remove ${label}`}
                      onClick={() => setValue(node.bind!, (values[node.bind!] as ToolValue[]).filter((_, at) => at !== index) as ToolValue)}
                    >
                      <XIcon />
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        );
      }
      case "table": {
        const rows = evaluate(node.rows, row);
        const columns = node.columns as Array<{ label: string; value: unknown }>;
        if (!Array.isArray(rows)) return <p className="text-ui-caption text-foreground-subtle">This table is unavailable for these values.</p>;
        return (
          <div className="max-w-full overflow-x-auto">
            <table className="w-full text-left text-ui-caption">
              <thead>
                <tr>{columns.map((column) => <th key={column.label} scope="col" className="border-b border-border p-2 font-medium">{column.label}</th>)}</tr>
              </thead>
              <tbody>
                {rows.map((item, index) => (
                  <tr key={index}>
                    {columns.map((column) => <td key={column.label} className="break-words border-b border-border/50 p-2">{toolDisplayText(evaluate(column.value, { item, index }))}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }
      case "chart": {
        const rows = evaluate(node.rows, row);
        if (!Array.isArray(rows) || !rows.length || !rows.every((entry) => typeof entry === "object" && entry !== null))
          return <p className="text-ui-caption text-foreground-subtle">This chart is unavailable for these values.</p>;
        const spec = { data: { values: rows }, mark: node.mark, encoding: { x: { field: node.x, type: node.xType ?? "nominal" }, y: { field: node.y, type: "quantitative" } } };
        return <ChartBlock source={JSON.stringify(spec)} theme={theme} />;
      }
      case "timer":
        return (
          <ToolTimer
            timer={node}
            state={tool.timers?.[path]}
            onChange={(next) => patch((current) => ({ ...current, timers: { ...current.timers, [path]: next } }))}
            onDone={() => (node.onDone ? run(node.onDone) : undefined)}
          />
        );
      case "celebrate": {
        const active = evaluate(node.when, row);
        return <ToolCelebration active={active === true || (typeof active === "number" && active !== 0)} message={node.message!} seed={(component.seed ?? 1) + path.length} />;
      }
    }
  };

  const message = notice ?? (copyStatus ? { tone: copyStatus.tone === "error" ? "error" : "info", text: copyStatus.message } : null);
  return (
    <div className="flex min-w-0 flex-col gap-3" data-answer-tool="">
      {render(toolRoot(component), "root")}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-ui-xs text-foreground-subtle">Works locally · values stay in this view</span>
        <span role="status" className={cn("text-ui-xs", message?.tone === "error" ? "text-destructive" : "text-foreground-subtle")} data-answer-tool-status="">
          {message?.text ?? ""}
        </span>
        <Button type="button" variant="ghost" size="xs" onClick={() => patch(() => ({}))}>
          Reset tool
        </Button>
      </div>
    </div>
  );
}

function ToolNode({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
