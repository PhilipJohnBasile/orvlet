// Runtime choices and first-model rows for first-run onboarding (specs/onboarding.md, row 2377).
import { planModelTrio, type ModelTrioRolePlan } from "@orvlet/shared";

export type OnboardingRuntimeId = "engine" | "ollama" | "other";
export type OnboardingRuntimeSettingsSection = "localModels" | "modelProvider";

export interface OnboardingRuntimeChoice {
  readonly id: OnboardingRuntimeId;
  readonly label: string;
  readonly description: string;
  /** Where the user finishes setup when the runtime has no in-dialog download. */
  readonly settingsHint: string | null;
  /** Target Models/Settings section for the direct actionable handoff button, if any. */
  readonly settingsSection: OnboardingRuntimeSettingsSection | null;
  /** Label for the direct actionable handoff button, if any. */
  readonly settingsActionLabel: string | null;
}

export const ONBOARDING_RUNTIME_CHOICES: readonly OnboardingRuntimeChoice[] = [
  {
    id: "engine",
    label: "Orvlet Engine",
    description: "Built-in local runtime. Models download on demand, only when you click Download.",
    settingsHint: null,
    settingsSection: null,
    settingsActionLabel: null,
  },
  {
    id: "ollama",
    label: "Ollama",
    description: "Use an Ollama server you already run, or start one from Models.",
    settingsHint: "Open Models → Local models to connect or start Ollama and pull a model.",
    settingsSection: "localModels",
    settingsActionLabel: "Open Local models",
  },
  {
    id: "other",
    label: "Cloud or custom provider",
    description: "Use an API key for a cloud provider or configure a custom endpoint.",
    settingsHint: "Open Models → Model settings to add a provider and API key.",
    settingsSection: "modelProvider",
    settingsActionLabel: "Open Model settings",
  },
];

export interface OnboardingModelRow {
  readonly role: string;
  readonly label: string;
  readonly repository: string;
  readonly state: ModelTrioRolePlan["state"];
  readonly canDownload: boolean;
  readonly note: string | null;
  /** Approximate download size from `model-trio.ts` (the download checks the real size). */
  readonly sizeLabel: string;
  /** The licence listed in `model-trio.ts`; the download's licence gate shows the engine's own. */
  readonly license: string;
}

const GIB = 1024 ** 3;

function approxSizeLabel(bytes: number): string {
  const gib = bytes / GIB;
  return `about ${gib >= 10 ? Math.round(gib) : gib.toFixed(1)} GB`;
}

export function onboardingModelRows(inputs: {
  modelIds: readonly string[];
  downloadingRepositories: readonly string[];
  memoryTotalBytes: number | undefined;
}): readonly OnboardingModelRow[] {
  return planModelTrio(inputs).map((entry) => ({
    role: entry.role.role,
    label: entry.role.label,
    repository: entry.role.repository,
    state: entry.state,
    canDownload: entry.state === "missing",
    note: entry.state === "unavailable" ? (entry.reason ?? null) : null,
    sizeLabel: approxSizeLabel(entry.role.approxBytes),
    license: entry.role.license,
  }));
}

/**
 * The rows of the Advanced Fast / Deep / Comparison disclosure on the reopened setup (first-run
 * rank 24): a role this Mac cannot run is left out, so the disclosure never shows a disabled row,
 * and it is not shown at all when no role fits.
 */
export function onboardingAdvancedTrioRows(rows: readonly OnboardingModelRow[]): readonly OnboardingModelRow[] {
  return rows.filter((row) => row.state !== "unavailable");
}

