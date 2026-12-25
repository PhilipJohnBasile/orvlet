// ============================================================
// Dynamic workflow availability (specs/dynamic-workflows.md, "Availability")
// ============================================================
// One value range shared by the Host services, desktop main and the renderer. The Host resolves
// the mode; no remote configuration is read.

export const DYNAMIC_WORKFLOW_MODES = ["disabled", "onDemand", "alwaysOn"] as const;
export type DynamicWorkflowMode = (typeof DYNAMIC_WORKFLOW_MODES)[number];

/**
 * Development override in the Host environment. Desktop main passes a valid inherited value only in
 * an unpackaged run (buildHostProcessEnv in desktopRuntimeEnv.ts); packaged builds never write it,
 * so the user's setting decides there.
 */
export const ORVLET_DYNAMIC_WORKFLOW_MODE_ENV = "ORVLET_DYNAMIC_WORKFLOW_MODE";

/** Mode used when the setting allows dynamic workflows (the default). */
export const DEFAULT_DYNAMIC_WORKFLOW_MODE: DynamicWorkflowMode = "alwaysOn";

export function normalizeDynamicWorkflowMode(value: unknown): DynamicWorkflowMode | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return (DYNAMIC_WORKFLOW_MODES as readonly string[]).includes(trimmed)
    ? (trimmed as DynamicWorkflowMode)
    : undefined;
}

/**
 * Parsing of the three-state service contract; consumers uniformly convert it to a boolean switch.
 * If onDemand later gains independent behavior, only the consumer side needs adjusting.
 */
export function isDynamicWorkflowModeEnabled(mode: DynamicWorkflowMode): boolean {
  return mode !== "disabled";
}

/** Where the resolved mode came from, for logs. `remote` is kept for older snapshots. */
export type DynamicWorkflowClientConfigSource = "remote" | "override" | "setting" | "default";

export interface DynamicWorkflowClientConfig {
  readonly mode: DynamicWorkflowMode;
  /** Equivalent to isDynamicWorkflowModeEnabled(mode); separate fields prevent each consumer from writing the rotation rules. */
  readonly enabled: boolean;
  readonly source: DynamicWorkflowClientConfigSource;
}

export function createDynamicWorkflowClientConfig(
  mode: DynamicWorkflowMode,
  source: DynamicWorkflowClientConfigSource,
): DynamicWorkflowClientConfig {
  return { mode, enabled: isDynamicWorkflowModeEnabled(mode), source };
}

/**
 * Resolves the dynamic workflow mode. Priority: a valid environment override, then the user's
 * setting (`settingEnabled === false` is `disabled`), then a legacy remote value, then the default
 * (`alwaysOn`).
 */
export function resolveDynamicWorkflowClientConfig(input: {
  remote?: unknown;
  env?: Record<string, string | undefined>;
  /** `AppSettings.dynamicWorkflowsEnabled`; undefined means the setting was never stored (on). */
  settingEnabled?: boolean;
}): DynamicWorkflowClientConfig {
  const override = normalizeDynamicWorkflowMode(input.env?.[ORVLET_DYNAMIC_WORKFLOW_MODE_ENV]);
  if (override) return createDynamicWorkflowClientConfig(override, "override");
  if (input.settingEnabled === false) return createDynamicWorkflowClientConfig("disabled", "setting");
  if (input.settingEnabled === true) {
    return createDynamicWorkflowClientConfig(DEFAULT_DYNAMIC_WORKFLOW_MODE, "setting");
  }
  const remoteMode = normalizeDynamicWorkflowMode(
    typeof input.remote === "object" && input.remote !== null
      ? (input.remote as { mode?: unknown }).mode
      : undefined,
  );
  if (remoteMode) return createDynamicWorkflowClientConfig(remoteMode, "remote");
  return createDynamicWorkflowClientConfig(DEFAULT_DYNAMIC_WORKFLOW_MODE, "default");
}

/**
 * The development override desktop main writes into the Host environment
 * (specs/dynamic-workflows.md, "Availability"):
 *
 *   - Unpackaged run: a valid inherited value is passed through; an invalid one is dropped, so the
 *     Host never has to judge its source;
 *   - Packaged builds (preview and production): nothing is written (the caller removes the
 *     inherited value), so the user's "Allow dynamic workflows" setting decides.
 */
export function resolveDynamicWorkflowModeHostEnv(options: {
  inheritedValue: string | undefined;
  isPackaged: boolean;
}): Record<string, string> {
  if (options.isPackaged) return {};
  const mode = normalizeDynamicWorkflowMode(options.inheritedValue);
  return mode ? { [ORVLET_DYNAMIC_WORKFLOW_MODE_ENV]: mode } : {};
}
