import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { PermissionRoutineDetails } from "@/lib/permissionPresentation.js";

/**
 * The steps of a SaveRoutine or RunRoutine approval (specs/routines.md): each step's number and all
 * its fields in full, with kept values marked as saved to a project file and withheld or refused
 * steps with their reason. Nothing is shortened: this is what the user approves.
 */
export function PermissionRoutineSteps({ routine }: { routine: PermissionRoutineDetails }) {
  const { intl } = useOrvletIntl();
  const statusId = (status: PermissionRoutineDetails["steps"][number]["status"]) =>
    routine.mode === "run"
      ? status === "saved" || status === "kept"
        ? "permission.routine.status.runs"
        : "permission.routine.status.needsUser"
      : `permission.routine.status.${status}`;
  return (
    <div className="flex flex-col gap-2" data-testid="permission-routine">
      {routine.overwrites ? (
        <p className="text-ui-base leading-5 text-foreground" data-testid="permission-routine-overwrite">
          {intl.formatMessage({ id: "permission.routine.overwrites" }, { name: routine.name })}
        </p>
      ) : null}
      {routine.mode === "save" ? (
        <p className="text-ui-base leading-5 text-foreground-subtle">
          {intl.formatMessage({ id: "permission.routine.projectFiles" })}
        </p>
      ) : null}
      <ol className="flex max-h-80 flex-col gap-2 overflow-auto">
        {routine.steps.map((step) => (
          <li
            key={step.number}
            className="rounded-lg bg-muted p-2"
            data-routine-step={step.number}
            data-routine-status={step.status}
          >
            <p className="text-ui-base leading-5 text-foreground">
              <span className="font-medium">
                {step.recordedStep !== undefined
                  ? intl.formatMessage(
                      { id: "permission.routine.stepRecorded" },
                      { number: step.number, recorded: step.recordedStep },
                    )
                  : intl.formatMessage({ id: "permission.routine.step" }, { number: step.number })}
              </span>{" "}
              <code className="font-mono">{step.tool}</code>{" "}
              <span className="text-foreground-subtle">— {intl.formatMessage({ id: statusId(step.status) })}</span>
            </p>
            {step.reason ? <p className="text-ui-sm leading-5 text-foreground-subtle">{step.reason}</p> : null}
            {step.literals?.length ? (
              <ul className="mt-1 flex flex-col text-ui-sm leading-5" data-routine-literals>
                {step.literals.map((literal, index) => (
                  <li key={index} data-literal-status={literal.status}>
                    <span className="text-foreground-subtle">
                      {intl.formatMessage({ id: `permission.routine.literal.${literal.status}` })}:
                    </span>{" "}
                    <span className="break-all font-mono text-foreground">{literal.text}</span>
                  </li>
                ))}
              </ul>
            ) : null}
            {step.fields.map((field) => (
              <div key={field.name} className="mt-1 flex min-w-0 flex-col">
                <span className="text-ui-sm text-foreground-subtle">{field.name}</span>
                <pre className="min-w-0 whitespace-pre-wrap break-all font-mono text-ui-base leading-5 text-foreground">
                  {field.value}
                </pre>
              </div>
            ))}
          </li>
        ))}
      </ol>
    </div>
  );
}
