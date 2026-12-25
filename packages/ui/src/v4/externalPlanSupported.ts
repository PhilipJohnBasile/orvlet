// External plan support flag for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only checks the
// external task options; no pane state is written.
export interface ExternalPlanSupportedInput {
  externalTaskOptions: { options?: { execution?: { transport?: string; planMode?: boolean } } | null; busy: boolean };
}

export function resolveExternalPlanSupported({ externalTaskOptions }: ExternalPlanSupportedInput) {
  const externalPlanSupported = externalTaskOptions.options?.execution?.transport === "opencode-http" && externalTaskOptions.options.execution.planMode && !externalTaskOptions.busy;
  return { externalPlanSupported };
}
