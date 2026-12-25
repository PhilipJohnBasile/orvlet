// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Which way a chat delete goes in this window (specs/recoverable-deletes.md): the Trash by default, a secure wipe
// when Settings → Data & storage → Secure wipe on delete is on or this platform has no Trash.
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { resolveDeleteMode, type DeleteMode } from "@/lib/recoverableTaskDelete.js";

export function useDeleteMode(): DeleteMode {
  const platform = useOptionalPlatform();
  const { settings } = useSettings();
  return resolveDeleteMode(settings?.secureWipeOnDelete === true, platform);
}
