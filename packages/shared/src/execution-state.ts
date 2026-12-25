import { z } from "zod";

/** auto reserved as internal authority; plan Only in the old format read the boundaries are accepted. */
export const executionPermissionModeSchema = z.enum(["build", "edit", "yolo", "turbo", "auto"]);
export const executionStateSchema = z.object({
  mode: executionPermissionModeSchema,
  planEnabled: z.boolean(),
});
export type ExecutionState = z.infer<typeof executionStateSchema>;

/** In accepting the limit fixed old request literature, it cannot be reinterpreted according to the current configuration when it is consumed in the bar. */
export function resolveExecutionState(
  input: { mode?: string; planEnabled?: boolean },
  current: ExecutionState = { mode: "build", planEnabled: false },
): ExecutionState {
  const mode = executionPermissionModeSchema.safeParse(input.mode);
  return {
    mode: mode.success ? mode.data : current.mode,
    planEnabled:
      input.planEnabled ??
      (input.mode === "plan" ? true : mode.success ? false : current.planEnabled),
  };
}
