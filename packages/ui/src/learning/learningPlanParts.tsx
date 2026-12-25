// Parts of the learning plans dialog (specs/guided-study.md, "Learning plans").
import { useState } from "react";
import {
  PLAN_DATE_STATES,
  PLAN_ITEM_KIND_LABELS,
  PLAN_ITEM_KINDS,
  type PlanDateState,
  type PlanItemInput,
  type PlanItemKind,
  type PlanView,
} from "@orvlet/shared/learning-plans";
import type { ILearningService, PlanRef } from "@orvlet/services";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  fromSelectValue,
  toSelectValue,
} from "@/components/ui/select.js";

export const DATE_STATE_LABEL: Record<PlanDateState, string> = { confirmed: "Confirmed", unverified: "Not verified", unavailable: "Date unavailable" };
export const EXPORT_STATE_LABEL = {
  "not-exported": "",
  exported: "In calendar file",
  "changed-since-export": "Changed since export",
  "cancel-pending": "Export again to remove",
} as const;

/** The local calendar date, which the Host uses for overdue and stale checks. */
export function localToday(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function nextId(prefix: string, taken: Array<{ id: string }>): string {
  for (let index = taken.length + 1; ; index++) {
    const id = `${prefix}-${index}`;
    if (!taken.some((entry) => entry.id === id)) return id;
  }
}

export interface ItemDraft {
  id: string;
  kind: PlanItemKind;
  title: string;
  target: string;
  due: string;
  dateState: PlanDateState;
  sourceLabel: string;
  sourceReference: string;
  checkedOn: string;
  notes: string;
}

export function draftOf(item: PlanView["items"][number] | null, id: string): ItemDraft {
  return {
    id: item?.id ?? id,
    kind: item?.kind ?? "deadline",
    title: item?.title ?? "",
    target: item?.target ?? "",
    due: item?.due ?? "",
    dateState: item?.dateState ?? "confirmed",
    sourceLabel: item?.source?.label ?? "",
    sourceReference: item?.source?.reference ?? "",
    checkedOn: item?.source?.checkedOn ?? localToday(),
    notes: item?.notes ?? "",
  };
}

export function inputOf(draft: ItemDraft, dependsOn?: string[]): PlanItemInput {
  return {
    id: draft.id,
    kind: draft.kind,
    title: draft.title,
    ...(draft.target ? { target: draft.target } : {}),
    ...(draft.dateState !== "unavailable" && draft.due ? { due: draft.due } : {}),
    dateState: draft.dateState,
    ...(draft.sourceLabel.trim()
      ? { source: { label: draft.sourceLabel, ...(draft.sourceReference.trim() ? { reference: draft.sourceReference.trim() } : {}), checkedOn: draft.checkedOn } }
      : {}),
    ...(dependsOn?.length ? { dependsOn } : {}),
    ...(draft.notes.trim() ? { notes: draft.notes } : {}),
  };
}

export function ItemForm({
  plan,
  initial,
  busy,
  label,
  onSave,
  onCancel,
}: {
  plan: PlanView;
  initial: ItemDraft;
  busy: boolean;
  label: string;
  onSave: (draft: ItemDraft) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const set = (change: Partial<ItemDraft>) => setDraft((current) => ({ ...current, ...change }));
  return (
    <div className="grid grid-cols-1 gap-2 rounded border border-border p-2 sm:grid-cols-2" data-testid="plan-item-form">
      <label className="flex flex-col gap-1 text-ui-xs">
        Kind
        <Select value={draft.kind} onValueChange={(value) => set({ kind: value as PlanItemKind })}>
          <SelectTrigger aria-label="Kind" className="w-full justify-between">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {PLAN_ITEM_KINDS.map((kind) => (
              <SelectItem key={kind} value={kind}>
                {PLAN_ITEM_KIND_LABELS[kind]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      <label className="flex flex-col gap-1 text-ui-xs">
        Institution or program
        <Select value={toSelectValue(draft.target)} onValueChange={(value) => set({ target: fromSelectValue(value) })}>
          <SelectTrigger aria-label="Institution or program" className="w-full justify-between">
            <SelectValue placeholder="None" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={toSelectValue("")}>None</SelectItem>
            {plan.targets.map((target) => (
              <SelectItem key={target.id} value={target.id}>
                {target.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      <label className="flex flex-col gap-1 text-ui-xs sm:col-span-2">
        Title
        <Input aria-label="Title" value={draft.title} maxLength={300} onChange={(event) => set({ title: event.target.value })} />
      </label>
      <label className="flex flex-col gap-1 text-ui-xs">
        Date
        <Select value={draft.dateState} onValueChange={(value) => set({ dateState: value as PlanDateState })}>
          <SelectTrigger aria-label="Date state" className="w-full justify-between">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {PLAN_DATE_STATES.map((state) => (
              <SelectItem key={state} value={state}>
                {DATE_STATE_LABEL[state]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      <label className="flex flex-col gap-1 text-ui-xs">
        Due date
        <Input type="date" aria-label="Due date" value={draft.due} disabled={draft.dateState === "unavailable"} onChange={(event) => set({ due: event.target.value })} />
      </label>
      <label className="flex flex-col gap-1 text-ui-xs">
        Source
        <Input aria-label="Source" placeholder="Where this comes from" value={draft.sourceLabel} maxLength={300} onChange={(event) => set({ sourceLabel: event.target.value })} />
      </label>
      <label className="flex flex-col gap-1 text-ui-xs">
        Checked on
        <Input type="date" aria-label="Checked on" value={draft.checkedOn} onChange={(event) => set({ checkedOn: event.target.value })} />
      </label>
      <label className="flex flex-col gap-1 text-ui-xs sm:col-span-2">
        Link or note for the source
        <Input aria-label="Source reference" value={draft.sourceReference} maxLength={500} onChange={(event) => set({ sourceReference: event.target.value })} />
      </label>
      <div className="flex justify-end gap-2 sm:col-span-2">
        <Button size="xs" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          size="xs"
          disabled={busy || !draft.title.trim() || (draft.dateState !== "unavailable" && !draft.due)}
          data-testid="plan-item-save"
          onClick={() => onSave(draft)}
        >
          {label}
        </Button>
      </div>
    </div>
  );
}

export function PlanGoalsAndTargets({
  plan,
  busy,
  service,
  planRef,
  run,
}: {
  plan: PlanView;
  busy: boolean;
  service: ILearningService;
  planRef: PlanRef;
  run: (operation: () => Promise<PlanView>, done?: string) => Promise<boolean>;
}) {
  const [goal, setGoal] = useState("");
  const [targetName, setTargetName] = useState("");
  const ref = () => planRef;
  return (
    <>
              <section className="flex flex-col gap-2" aria-label="Goals">
                <h4 className="text-ui-sm font-medium">Goals</h4>
                <ul className="flex flex-col gap-1" data-testid="plan-goals">
                  {plan.goals.map((entry) => (
                    <li key={entry.id} className="flex items-center gap-2 text-ui-sm">
                      <input
                        type="checkbox"
                        aria-label={`Goal done: ${entry.text}`}
                        checked={entry.done}
                        disabled={busy}
                        onChange={() => void run(() => service.savePlanGoal({ ...ref(), goal: { ...entry, done: !entry.done } }))}
                      />
                      <span className={cn("min-w-0 flex-1 break-words", entry.done && "line-through")}>{entry.text}</span>
                      <Button size="xs" variant="ghost" disabled={busy} aria-label={`Remove goal ${entry.text}`} onClick={() => void run(() => service.removePlanGoal({ ...ref(), goalId: entry.id }))}>
                        Remove
                      </Button>
                    </li>
                  ))}
                </ul>
                <div className="flex gap-2">
                  <Input aria-label="New goal" placeholder="A learning goal" value={goal} maxLength={300} onChange={(event) => setGoal(event.target.value)} />
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy || !goal.trim()}
                    data-testid="plan-goal-add"
                    onClick={() =>
                      void run(() => service.savePlanGoal({ ...ref(), goal: { id: nextId("goal", plan.goals), text: goal, done: false } })).then((ok) => {
                        if (ok) setGoal("");
                      })
                    }
                  >
                    Add goal
                  </Button>
                </div>
              </section>

              <section className="flex flex-col gap-2" aria-label="Institutions and programs">
                <h4 className="text-ui-sm font-medium">Institutions and programs</h4>
                <ul className="flex flex-wrap gap-2" data-testid="plan-targets">
                  {plan.targets.map((entry) => (
                    <li key={entry.id} className="flex items-center gap-1 rounded border border-border px-2 py-0.5 text-ui-sm">
                      {entry.name}
                      <Button size="xs" variant="ghost" disabled={busy} aria-label={`Remove ${entry.name}`} onClick={() => void run(() => service.removePlanTarget({ ...ref(), targetId: entry.id }))}>
                        ×
                      </Button>
                    </li>
                  ))}
                </ul>
                <div className="flex gap-2">
                  <Input aria-label="New institution or program" placeholder="Institution or program" value={targetName} maxLength={300} onChange={(event) => setTargetName(event.target.value)} />
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy || !targetName.trim()}
                    data-testid="plan-target-add"
                    onClick={() =>
                      void run(() => service.savePlanTarget({ ...ref(), target: { id: nextId("target", plan.targets), name: targetName } })).then((ok) => {
                        if (ok) setTargetName("");
                      })
                    }
                  >
                    Add
                  </Button>
                </div>
              </section>

    </>
  );
}

export function PlanTitleHeader({
  title,
  renaming,
  busy,
  onStartRename,
  onChangeRename,
  onCancelRename,
  onSaveRename,
}: {
  title: string;
  renaming: string | null;
  busy: boolean;
  onStartRename: () => void;
  onChangeRename: (value: string) => void;
  onCancelRename: () => void;
  onSaveRename: (title: string) => void;
}) {
  if (renaming !== null) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Input aria-label="Plan title" data-testid="plan-rename-input" value={renaming} maxLength={300} className="min-w-44 flex-1" onChange={(event) => onChangeRename(event.target.value)} />
        <Button size="xs" disabled={busy || !renaming.trim()} data-testid="plan-rename-save" onClick={() => onSaveRename(renaming.trim())}>
          Save
        </Button>
        <Button size="xs" variant="ghost" disabled={busy} onClick={onCancelRename}>
          Cancel
        </Button>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <h3 className="min-w-0 flex-1 break-words text-ui-lg font-medium">{title}</h3>
      <Button size="xs" variant="ghost" disabled={busy} data-testid="plan-rename" onClick={onStartRename}>
        Rename
      </Button>
    </div>
  );
}
