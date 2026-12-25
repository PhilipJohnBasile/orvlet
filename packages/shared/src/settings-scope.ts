// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3193/3209: layered settings. A value comes from the built-in default, the repository's checked-in
// `.orvlet/environment.toml` settings table, this device (the environment) or a project; the nearest
// layer that has a value wins. The chain says where the shown value comes from, "Mixed" says that
// several targets hold different values, and resetting a layer makes the target inherit again. Pure.
export type SettingSource = "default" | "environment" | "repository" | "project";

export interface SettingLayers<T> {
  default: T;
  /** The checked-in repository file (`.orvlet/environment.toml`, `[settings]`). */
  repository?: T | undefined;
  environment?: T | undefined;
  project?: T | undefined;
}

export interface ResolvedSetting<T> {
  value: T;
  source: SettingSource;
  /** Every layer, nearest first, with the value it holds (undefined = inherits). */
  chain: Array<{ source: SettingSource; value: T | undefined }>;
}

export function resolveLayeredSetting<T>(layers: SettingLayers<T>): ResolvedSetting<T> {
  const chain: ResolvedSetting<T>["chain"] = [
    { source: "project", value: layers.project },
    { source: "environment", value: layers.environment },
    { source: "repository", value: layers.repository },
    { source: "default", value: layers.default },
  ];
  const nearest = chain.find((entry) => entry.value !== undefined) ?? chain[chain.length - 1]!;
  return { value: nearest.value as T, source: nearest.source, chain };
}

/** The label for several targets at once: the shared source and value, or "Mixed" when they differ. */
export function summarizeTargets<T>(resolved: ReadonlyArray<ResolvedSetting<T>>): { mixed: boolean; source: SettingSource | null; value: T | null } {
  const first = resolved[0];
  if (!first) return { mixed: false, source: null, value: null };
  const same = resolved.every((entry) => entry.source === first.source && Object.is(entry.value, first.value));
  return same ? { mixed: false, source: first.source, value: first.value } : { mixed: true, source: null, value: null };
}

export const SOURCE_LABELS: Record<SettingSource, string> = {
  default: "Built-in default",
  environment: "This device",
  repository: "Set by the repository file",
  project: "This project",
};
