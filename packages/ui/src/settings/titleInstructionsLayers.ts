// Row 3193: the title-instructions value under the Settings target: this device, one project, or every
// open project at once (where differing values read as Mixed). Pure so the chain and Mixed states are
// covered without rendering.
import { resolveLayeredSetting, summarizeTargets, type ResolvedSetting } from "@orvlet/shared/settings-scope";

export type TitleInstructionsTarget =
  | { kind: "device" }
  | { kind: "project"; key: string }
  | { kind: "all" };

export interface TitleInstructionsView {
  resolved: ResolvedSetting<string> | null;
  mixed: boolean;
  shown: string;
  canReset: boolean;
}

export function titleInstructionsView(params: {
  target: TitleInstructionsTarget;
  projectKeys: readonly string[];
  environment: string | undefined;
  projectValues: Readonly<Record<string, string | undefined>>;
}): TitleInstructionsView {
  const resolveFor = (key: string | null) =>
    resolveLayeredSetting<string>({
      default: "",
      environment: params.environment?.trim() ? params.environment : undefined,
      project: key && params.projectValues[key]?.trim() ? params.projectValues[key] : undefined,
    });
  if (params.target.kind === "all") {
    const summary = summarizeTargets(params.projectKeys.map((key) => resolveFor(key)));
    return {
      resolved: null,
      mixed: summary.mixed,
      shown: summary.mixed ? "" : (summary.value ?? ""),
      canReset: params.projectKeys.some((key) => params.projectValues[key]?.trim()),
    };
  }
  const resolved = resolveFor(params.target.kind === "project" ? params.target.key : null);
  return {
    resolved,
    mixed: false,
    shown: resolved.value,
    canReset: params.target.kind === "project" && params.projectValues[params.target.key]?.trim() !== undefined,
  };
}
