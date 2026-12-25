// "Also run in" on a standalone scheduled task (ledger row 1908; specs/scheduled-tasks.md, "Several
// projects"): the task's own project is the first; every checked project gets its own task on each run,
// and the run history shows one result per project.
import { AUTOMATION_MAX_PROJECTS, automationProjectKey, type OrvletAutomationProjectTarget } from "@orvlet/shared";
import { Checkbox } from "@/components/ui/checkbox.js";

export interface AutomationProjectChoice extends OrvletAutomationProjectTarget {
  label: string;
}

/** The checked projects after one is toggled; the limit counts the task's own project too. */
export function toggleExtraProject(
  selected: readonly OrvletAutomationProjectTarget[],
  target: OrvletAutomationProjectTarget,
  checked: boolean,
): OrvletAutomationProjectTarget[] {
  const key = automationProjectKey(target);
  const without = selected.filter((entry) => automationProjectKey(entry) !== key);
  if (!checked) return without;
  if (without.length + 1 >= AUTOMATION_MAX_PROJECTS) return [...selected];
  return [
    ...without,
    { workspacePath: target.workspacePath, ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}) },
  ];
}

export function AutomationProjectsField({
  fieldClassName,
  primaryLabel,
  choices,
  selected,
  disabledReason,
  onChange,
}: {
  fieldClassName: string;
  /** The task's own project. */
  primaryLabel: string;
  /** Every other project that can be picked. */
  choices: readonly AutomationProjectChoice[];
  selected: readonly OrvletAutomationProjectTarget[];
  /** Why the field is unavailable (a task bound to one chat, a runner target), or undefined. */
  disabledReason?: string;
  onChange: (next: OrvletAutomationProjectTarget[]) => void;
}) {
  const selectedKeys = new Set(selected.map(automationProjectKey));
  const atLimit = selected.length + 1 >= AUTOMATION_MAX_PROJECTS;
  return (
    <div className={fieldClassName} data-testid="automation-projects-field">
      <span className="text-ui-base font-normal leading-5 text-foreground-subtle">Also run in these projects</span>
      {disabledReason ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="automation-projects-disabled">
          {disabledReason}
        </p>
      ) : choices.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="automation-projects-empty">
          Open another project in this window to run this task there too.
        </p>
      ) : (
        <ul className="space-y-1" data-testid="automation-projects-list">
          {choices.map((choice) => {
            const key = automationProjectKey(choice);
            const checked = selectedKeys.has(key);
            const id = `automation-project-${encodeURIComponent(key)}`;
            return (
              <li key={key} className="flex items-center gap-2">
                <Checkbox
                  id={id}
                  data-testid="automation-project-option"
                  data-project-key={key}
                  checked={checked}
                  disabled={!checked && atLimit}
                  onCheckedChange={(next) => onChange(toggleExtraProject(selected, choice, next === true))}
                />
                <label htmlFor={id} className="min-w-0 truncate text-ui-base text-foreground">
                  {choice.label}
                </label>
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-ui-sm text-foreground-subtle">
        Runs in {primaryLabel}
        {selected.length > 0 ? ` and ${selected.length} more project${selected.length === 1 ? "" : "s"}` : ""} on each run, a separate task in each project. At most {AUTOMATION_MAX_PROJECTS} projects.
      </p>
    </div>
  );
}
