import type { QuickEntryPreset } from "@orvlet/shared";

export interface GlobalShortcutLike {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
}

export interface QuickEntrySettings {
  enabled: boolean;
  /** Absent means the platform default. */
  shortcut?: string;
  /** `/command` ask presets (row 2451): model and system prompt the panel may fix per question. */
  presets?: readonly QuickEntryPreset[];
}
