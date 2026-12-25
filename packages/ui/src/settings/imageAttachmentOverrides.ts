// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3209: Reset all on a layered setting removes only that setting from every project, so the
// repository file or the default applies again; other project overrides are untouched.
export type ProjectSettingOverrides = Record<
  string,
  { imageAttachmentMaxMb?: number; titleInstructions?: string }
>;

export function clearImageAttachmentOverrides(overrides: ProjectSettingOverrides): ProjectSettingOverrides {
  const next: ProjectSettingOverrides = {};
  for (const [key, entry] of Object.entries(overrides)) {
    const { imageAttachmentMaxMb: _removed, ...rest } = entry;
    if (Object.keys(rest).length > 0) next[key] = rest;
  }
  return next;
}
