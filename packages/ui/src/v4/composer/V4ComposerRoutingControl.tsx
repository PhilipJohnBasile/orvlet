// The task's model routing and review loops (specs/model-routing-and-review-loops.md). A composer
// button opens a dialog with one section per part; Save sends the v4 setTaskRouting command, and
// the owning agent validates and stores the setting. Every model list shows only the user's own
// configured models; nothing is selected for the user.
import { RouteIcon } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import type { ModelSelectionView } from "@orvlet/services";
import { describeConfidenceReceipt, type TaskRouting, type TaskRoutingState } from "@orvlet/shared/task-routing";
import { formatModelDisplayName } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { advisorChoiceValue, advisorModelGroups } from "@/v4/composer/V4ComposerAdvisorPicker.js";
import {
  TASK_ROUTING_OFF,
  formFromRouting,
  routingFromForm,
  taskRoutingPartCount,
  type TaskRoutingFormState,
} from "@/v4/composer/taskRoutingForm.js";

type Groups = ReturnType<typeof advisorModelGroups>;

function ModelSelect({
  id,
  value,
  groups,
  offLabel,
  onChange,
}: {
  id: string;
  value: string;
  groups: Groups;
  offLabel: string;
  onChange: (value: string) => void;
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger id={id} data-testid={`task-routing-${id}`} className="w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent className="max-h-[50vh]">
        <SelectItem value={TASK_ROUTING_OFF}>{offLabel}</SelectItem>
        {groups.map((group) => (
          <SelectGroup key={group.providerId}>
            <SelectLabel>{group.label}</SelectLabel>
            {group.models.map((model) => (
              <SelectItem key={advisorChoiceValue(model)} value={advisorChoiceValue(model)}>
                {formatModelDisplayName(model.modelId)}
              </SelectItem>
            ))}
          </SelectGroup>
        ))}
      </SelectContent>
    </Select>
  );
}

function ThresholdInput({ id, label, value, onChange }: { id: string; label: string; value: number; onChange: (value: number) => void }) {
  return (
    <label className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
      {label}
      <Input
        type="number"
        min={0.05}
        max={0.99}
        step={0.05}
        value={value}
        data-testid={`task-routing-${id}`}
        className="w-24"
        onChange={(event) => onChange(Number(event.target.value))}
      />
    </label>
  );
}

function Section({ title, help, children }: { title: string; help: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="text-ui-base font-medium text-foreground">{title}</h3>
      <p className="text-ui-sm text-foreground-subtle">{help}</p>
      {children}
    </section>
  );
}

export function V4ComposerRoutingControl({
  modelSelectionView,
  taskRouting,
  hasAdvisor,
  disabled,
  onSave,
}: {
  modelSelectionView: ModelSelectionView | null | undefined;
  taskRouting: TaskRoutingState | undefined;
  hasAdvisor: boolean;
  disabled: boolean;
  onSave: (routing: TaskRouting | null) => void;
}) {
  const { intl } = useOrvletIntl();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<TaskRoutingFormState>(() => formFromRouting(taskRouting));
  const groups = useMemo(() => advisorModelGroups(modelSelectionView), [modelSelectionView]);
  const count = taskRoutingPartCount(taskRouting);
  const title =
    count > 0
      ? intl.formatMessage({ id: "taskRouting.control.titleOn" }, { count: String(count) })
      : intl.formatMessage({ id: "taskRouting.control.titleOff" });
  const off = intl.formatMessage({ id: "taskRouting.dialog.off" });
  const update = (patch: Partial<TaskRoutingFormState>) => setForm((current) => ({ ...current, ...patch }));

  return (
    <>
      <ControlHintTooltip title={title}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          aria-label={title}
          data-testid="composer-task-routing"
          data-parts={String(count)}
          className="h-7 gap-1 px-1.5 text-ui-sm text-foreground-subtle"
          onClick={() => {
            setForm(formFromRouting(taskRouting));
            setOpen(true);
          }}
        >
          <RouteIcon className={count > 0 ? "size-4 text-foreground" : "size-4"} aria-hidden="true" />
          {count > 0 ? <span className="hidden @md/composer:inline">{count}</span> : null}
        </Button>
      </ControlHintTooltip>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85vh] max-w-xl overflow-y-auto rounded-2xl" data-testid="task-routing-dialog">
          <DialogHeader>
            <DialogTitle>{intl.formatMessage({ id: "taskRouting.dialog.title" })}</DialogTitle>
            <DialogDescription>{intl.formatMessage({ id: "taskRouting.dialog.description" })}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-5">
            <Section title={intl.formatMessage({ id: "taskRouting.lead.label" })} help={intl.formatMessage({ id: "taskRouting.lead.help" })}>
              <ModelSelect id="lead" value={form.lead} groups={groups} offLabel={off} onChange={(lead) => update({ lead })} />
              {form.lead !== TASK_ROUTING_OFF ? (
                <label className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
                  {intl.formatMessage({ id: "taskRouting.lead.turns" })}
                  <Input
                    type="number"
                    min={1}
                    max={20}
                    value={form.leadTurns}
                    data-testid="task-routing-lead-turns"
                    className="w-20"
                    onChange={(event) => update({ leadTurns: Number(event.target.value) })}
                  />
                  {taskRouting?.lead
                    ? intl.formatMessage(
                        { id: "taskRouting.lead.used" },
                        { used: String(taskRouting.leadTurnsUsed), turns: String(taskRouting.lead.turns) },
                      )
                    : null}
                </label>
              ) : null}
            </Section>
            <Section title={intl.formatMessage({ id: "taskRouting.planner.label" })} help={intl.formatMessage({ id: "taskRouting.planner.help" })}>
              <ModelSelect id="planner" value={form.planner} groups={groups} offLabel={off} onChange={(planner) => update({ planner })} />
            </Section>
            <Section title={intl.formatMessage({ id: "taskRouting.refusal.label" })} help={intl.formatMessage({ id: "taskRouting.refusal.help" })}>
              <ModelSelect id="refusal" value={form.refusal} groups={groups} offLabel={off} onChange={(refusal) => update({ refusal })} />
            </Section>
            <Section title={intl.formatMessage({ id: "taskRouting.advisor.label" })} help={intl.formatMessage({ id: hasAdvisor ? "taskRouting.advisor.help" : "taskRouting.advisor.needsAdvisor" })}>
              <Select
                value={form.advisorReview}
                disabled={!hasAdvisor && form.advisorReview === "off"}
                onValueChange={(value) => update({ advisorReview: value as TaskRoutingFormState["advisorReview"] })}
              >
                <SelectTrigger data-testid="task-routing-advisor" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="off">{off}</SelectItem>
                  <SelectItem value="concerns">{intl.formatMessage({ id: "taskRouting.advisor.concerns" })}</SelectItem>
                  <SelectItem value="block">{intl.formatMessage({ id: "taskRouting.advisor.block" })}</SelectItem>
                </SelectContent>
              </Select>
            </Section>
            <Section title={intl.formatMessage({ id: "taskRouting.toolReview.label" })} help={intl.formatMessage({ id: "taskRouting.toolReview.help" })}>
              <Select value={form.toolReview} onValueChange={(value) => update({ toolReview: value as TaskRoutingFormState["toolReview"] })}>
                <SelectTrigger data-testid="task-routing-tool-review" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="off">{off}</SelectItem>
                  <SelectItem value="changes">{intl.formatMessage({ id: "taskRouting.toolReview.changes" })}</SelectItem>
                  <SelectItem value="all">{intl.formatMessage({ id: "taskRouting.toolReview.all" })}</SelectItem>
                </SelectContent>
              </Select>
              {form.toolReview !== "off" ? (
                <Textarea
                  value={form.toolReviewInstructions}
                  maxLength={2_000}
                  rows={2}
                  aria-label={intl.formatMessage({ id: "taskRouting.toolReview.instructions" })}
                  placeholder={intl.formatMessage({ id: "taskRouting.toolReview.instructions" })}
                  data-testid="task-routing-tool-review-instructions"
                  onChange={(event) => update({ toolReviewInstructions: event.target.value })}
                />
              ) : null}
            </Section>
            <Section title={intl.formatMessage({ id: "taskRouting.selfCritique.label" })} help={intl.formatMessage({ id: "taskRouting.selfCritique.help" })}>
              <Select value={form.selfCritique} onValueChange={(value) => update({ selfCritique: value as TaskRoutingFormState["selfCritique"] })}>
                <SelectTrigger data-testid="task-routing-self-critique" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="off">{off}</SelectItem>
                  {(["1", "2", "3"] as const).map((rounds) => (
                    <SelectItem key={rounds} value={rounds}>
                      {intl.formatMessage({ id: "taskRouting.selfCritique.rounds" }, { count: rounds })}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Section>
            <Section title={intl.formatMessage({ id: "taskRouting.pruning.label" })} help={intl.formatMessage({ id: "taskRouting.pruning.help" })}>
              <Select value={form.pruning} onValueChange={(value) => update({ pruning: value as TaskRoutingFormState["pruning"] })}>
                <SelectTrigger data-testid="task-routing-pruning" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="off">{off}</SelectItem>
                  {(["1", "2", "3"] as const).map((retries) => (
                    <SelectItem key={retries} value={retries}>
                      {intl.formatMessage({ id: "taskRouting.pruning.retries" }, { count: retries })}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {form.pruning !== "off" ? (
                <ThresholdInput id="pruning-threshold" label={intl.formatMessage({ id: "taskRouting.confidence.threshold" })} value={form.pruningThreshold} onChange={(pruningThreshold) => update({ pruningThreshold })} />
              ) : null}
            </Section>
            <Section title={intl.formatMessage({ id: "taskRouting.handoff.label" })} help={intl.formatMessage({ id: "taskRouting.handoff.help" })}>
              <ModelSelect id="handoff" value={form.handoff} groups={groups} offLabel={off} onChange={(handoff) => update({ handoff })} />
              {form.handoff !== TASK_ROUTING_OFF ? (
                <ThresholdInput id="handoff-threshold" label={intl.formatMessage({ id: "taskRouting.confidence.threshold" })} value={form.handoffThreshold} onChange={(handoffThreshold) => update({ handoffThreshold })} />
              ) : null}
            </Section>
            <Section
              title="Automatic model routing"
              help="Picks one of your configured models for each request from its difficulty, and sets the reasoning effort. Models whose ids state their size (for example Qwen3-8B and Qwen3-1.7B) are ranked; a manual model pick wins the turn."
            >
              <Select value={form.autoRouting} onValueChange={(value) => update({ autoRouting: value as TaskRoutingFormState["autoRouting"] })}>
                <SelectTrigger data-testid="task-routing-auto" className="w-full" aria-label="Automatic model routing">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="off">{off}</SelectItem>
                  <SelectItem value="standard">Standard effort</SelectItem>
                  <SelectItem value="high">High effort</SelectItem>
                  <SelectItem value="max">Max effort</SelectItem>
                </SelectContent>
              </Select>
              {form.autoRouting !== "off" ? (
                <p className="text-ui-sm text-foreground-subtle" data-testid="task-routing-auto-hint">
                  Each request is routed by its own difficulty; the Request inspector shows the model, the tier and why.
                </p>
              ) : null}
            </Section>
            <Section title={intl.formatMessage({ id: "taskRouting.adaptive.label" })} help={intl.formatMessage({ id: "taskRouting.adaptive.help" })}>
              <Select value={form.adaptive} onValueChange={(value) => update({ adaptive: value as TaskRoutingFormState["adaptive"] })}>
                <SelectTrigger data-testid="task-routing-adaptive" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="off">{off}</SelectItem>
                  <SelectItem value="shadow">{intl.formatMessage({ id: "taskRouting.adaptive.shadow" })}</SelectItem>
                  <SelectItem value="route">{intl.formatMessage({ id: "taskRouting.adaptive.route" })}</SelectItem>
                  <SelectItem value="full">{intl.formatMessage({ id: "taskRouting.adaptive.full" })}</SelectItem>
                </SelectContent>
              </Select>
              {taskRouting?.adaptiveSummary ? (
                <p className="text-ui-sm text-foreground-subtle" data-testid="task-routing-adaptive-summary">
                  {intl.formatMessage(
                    { id: "taskRouting.adaptive.summary" },
                    {
                      decisions: String(taskRouting.adaptiveSummary.decisions),
                      agreements: String(taskRouting.adaptiveSummary.agreements),
                      resolved: String(taskRouting.adaptiveSummary.resolved),
                    },
                  )}
                </p>
              ) : null}
              {form.adaptive === "route" || form.adaptive === "full" ? (
                <label className="flex items-start gap-2 text-ui-sm text-foreground-subtle">
                  <Checkbox
                    data-testid="task-routing-adaptive-promotion"
                    className="mt-0.5"
                    checked={form.adaptivePromotion}
                    onCheckedChange={(checked) => update({ adaptivePromotion: checked === true })}
                  />
                  {intl.formatMessage({ id: "taskRouting.adaptive.promotion" })}
                </label>
              ) : null}
            </Section>
            {taskRouting?.confidenceReceipts?.length ? (
              <Section title={intl.formatMessage({ id: "taskRouting.receipts.label" })} help={intl.formatMessage({ id: "taskRouting.receipts.help" })}>
                <ul className="flex flex-col gap-1 text-ui-sm text-foreground-subtle" data-testid="task-routing-receipts">
                  {[...taskRouting.confidenceReceipts].reverse().map((receipt) => (
                    <li key={`${receipt.at}:${receipt.action}`}>
                      <span className="tabular-nums">{new Date(receipt.at).toLocaleTimeString()}</span> · {describeConfidenceReceipt(receipt)}
                    </li>
                  ))}
                </ul>
              </Section>
            ) : null}
            <p className="text-ui-sm text-foreground-subtle">{intl.formatMessage({ id: "taskRouting.dialog.taskModel" })}</p>
          </div>
          <DialogFooter>
            {count > 0 ? (
              <Button
                type="button"
                variant="ghost"
                data-testid="task-routing-off"
                onClick={() => {
                  setOpen(false);
                  onSave(null);
                }}
              >
                {intl.formatMessage({ id: "taskRouting.turnOff" })}
              </Button>
            ) : null}
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              {intl.formatMessage({ id: "taskRouting.cancel" })}
            </Button>
            <Button
              type="button"
              data-testid="task-routing-save"
              onClick={() => {
                setOpen(false);
                onSave(routingFromForm(form));
              }}
            >
              {intl.formatMessage({ id: "taskRouting.save" })}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
