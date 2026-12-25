/**
 * Frozen HF2000 audit qualification lookup for the Model library
 * (specs/hf2000-model-library-qualification-row1458.md). Display only: this never
 * starts, blocks or alters a download and never accepts a license.
 */
import { HF2000_QUALIFICATION_ENTRIES, HF2000_QUALIFICATION_REASONS } from "./hf2000QualificationData.js";

export type Hf2000QualificationState = "accepted" | "verified-native-helper" | "not-verified";

export interface Hf2000Qualification {
  /** Frozen audit rank (1-2000). */
  readonly rank: number;
  readonly state: Hf2000QualificationState;
  /** Recorded state, as shown to the user. */
  readonly stateLabel: string;
  /** Recorded reason from the frozen audit row. */
  readonly reason: string;
  /** Whether the frozen audit records the repository as gated. */
  readonly gated: boolean;
  /** Pinned revision the audit covers. */
  readonly revision: string;
}

const STATE_BY_CODE: ReadonlyArray<{ state: Hf2000QualificationState; label: string }> = [
  { state: "accepted", label: "Accepted" },
  { state: "verified-native-helper", label: "Verified native helper" },
  { state: "not-verified", label: "Not verified" },
];

const BY_REPOSITORY = new Map<string, Hf2000Qualification>(
  HF2000_QUALIFICATION_ENTRIES.map(([repository, rank, stateCode, gated, reasonIndex, revision]) => [
    repository,
    {
      rank,
      state: STATE_BY_CODE[stateCode]?.state ?? "not-verified",
      stateLabel: STATE_BY_CODE[stateCode]?.label ?? "Not verified",
      reason: HF2000_QUALIFICATION_REASONS[reasonIndex] ?? "Not verified in the frozen audit.",
      gated: gated === 1,
      revision,
    },
  ]),
);

/**
 * The frozen audit's qualification for a Hugging Face repository id, matched
 * case-insensitively. Undefined when the audit does not cover the repository:
 * Orvlet claims no qualification it has not recorded.
 */
export function hf2000QualificationForRepository(repositoryId: string): Hf2000Qualification | undefined {
  return BY_REPOSITORY.get(repositoryId.trim().toLowerCase());
}

/** One-line qualification summary for the Details dialog. */
export function describeHf2000Qualification(qualification: Hf2000Qualification): string {
  const base = `Frozen HF2000 audit (2026-10-06), rank ${qualification.rank}: ${qualification.stateLabel}. ${qualification.reason}`;
  return qualification.state === "not-verified"
    ? `${base} Orvlet has not verified this checkpoint for native use.`
    : base;
}
