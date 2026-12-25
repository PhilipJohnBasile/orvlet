import { parseCliConfigOverrides } from "@orvlet/adapters/config";
import type { RuntimeConfigPatch } from "@orvlet/contracts";
import type { GlobalOptions } from "@orvlet/shared-types";
import type { parseGlobalArgs } from "./arguments.js";

type Values = ReturnType<typeof parseGlobalArgs>["values"];

export function readCliConfigOverrides(
  input: GlobalOptions["configOverrides"],
): RuntimeConfigPatch | undefined {
  return input ? parseCliConfigOverrides(input) : undefined;
}

export function configOverrideInput(values: Values): GlobalOptions["configOverrides"] {
  if (!values.config?.length && !values.enable?.length && !values.disable?.length) return undefined;
  return { assignments: values.config, enable: values.enable, disable: values.disable };
}

export function admitConfigOverrides(
  values: Values,
  command: string,
): RuntimeConfigPatch | undefined {
  const input = configOverrideInput(values);
  if (!input) return undefined;
  if (
    values.prompt === undefined &&
    values.target === undefined &&
    command !== "tui" &&
    command !== "exec" &&
    command !== "review"
  ) {
    throw new Error(
      "--config, --enable, and --disable are supported by tui, --prompt, --target, exec, and review only.",
    );
  }
  const patch = readCliConfigOverrides(input);
  if (
    command === "review" &&
    patch?.permission?.mode !== undefined &&
    patch.permission.mode !== "plan"
  ) {
    throw new Error('review is read-only and only permits permission.mode="plan".');
  }
  return patch;
}
