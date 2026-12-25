// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3193: Reset all on the title-instructions row removes only that wording from every project.
import type { ProjectSettingOverrides } from "@/settings/imageAttachmentOverrides.js";

export function clearTitleInstructionOverrides(overrides: ProjectSettingOverrides): ProjectSettingOverrides {
  const next: ProjectSettingOverrides = {};
  for (const [key, entry] of Object.entries(overrides)) {
    const { titleInstructions: _removed, ...rest } = entry;
    if (Object.keys(rest).length > 0) next[key] = rest;
  }
  return next;
}
