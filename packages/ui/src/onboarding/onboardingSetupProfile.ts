/**
 * First-install setup profiles (row 2432, specs/onboarding-setup-profiles-row-2432.md). Orvlet itself is one
 * Electron bundle; the optional training components are the Python add-on's managed environment.
 * Chat only installs nothing else. Chat and training records the choice and points at Settings → Train,
 * where the pinned environment is installed only after the user confirms it.
 */
import { addonInstalledBytes, TRAINING_ADDON_PACKAGES } from "@orvlet/shared";

export type SetupProfileId = "chat" | "chat-training";

export interface SetupProfile {
  readonly id: SetupProfileId;
  readonly label: string;
  readonly description: string;
  /** Extra bytes the profile's optional components take on disk; chat only adds nothing. */
  readonly componentsBytes: number;
}

const TRAINING_COMPONENTS_BYTES = addonInstalledBytes(TRAINING_ADDON_PACKAGES);

export const SETUP_PROFILES: readonly SetupProfile[] = [
  {
    id: "chat",
    label: "Chat only",
    description: "Chat, local models, the engine, images, and voice.",
    componentsBytes: 0,
  },
  {
    id: "chat-training",
    label: "Chat and training",
    description: "Everything in Chat only, plus the optional Python training set (mlx-lm and its pinned packages).",
    componentsBytes: TRAINING_COMPONENTS_BYTES,
  },
];

/** A stored or missing value reads as chat only. */
export function setupProfile(id: string | undefined): SetupProfile {
  return SETUP_PROFILES.find((profile) => profile.id === id) ?? SETUP_PROFILES[0]!;
}

/** Whole decimal MB, rounded up so a shown size is never smaller than the installed one. */
export function setupProfileSizeMB(profile: SetupProfile): number {
  return Math.ceil(profile.componentsBytes / 1_000_000);
}

export function describeSetupProfileSize(profile: SetupProfile): string {
  if (profile.componentsBytes === 0) return "No extra components";
  const mb = setupProfileSizeMB(profile);
  return `About ${mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${mb} MB`} of training components`;
}

/** One line for the Settings → Train profile card. */
export function describeSetupProfile(profile: SetupProfile): string {
  return profile.id === "chat"
    ? "This install is chat only. Training adds the optional Python set; nothing is installed until you set up Python above."
    : "This install includes training. The Python set is installed above only when you confirm it.";
}
