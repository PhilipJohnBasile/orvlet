/**
 * Settings → Voice data that comes from Main besides the voice status (specs/voice-input.md,
 * "Microphone, dictionary and recent dictations"; specs/voice-conversation.md, "Entry points"): the
 * connected microphones, the recent dictations and the system-wide voice mode shortcut status.
 * Re-read when the section opens, when the window regains focus and when `refreshKey` changes.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  IPlatformService,
  VoiceInputDevice,
  VoiceModeShortcutStatus,
  VoiceRecentDictation,
} from "@orvlet/shared";
import { logger } from "@/logger.js";

export function useVoiceSettingsExtras(platform: IPlatformService | null | undefined, refreshKey: unknown) {
  const [devices, setDevices] = useState<VoiceInputDevice[]>([]);
  const [devicesMessage, setDevicesMessage] = useState<string | null>(null);
  const [recent, setRecent] = useState<VoiceRecentDictation[]>([]);
  const [voiceModeShortcut, setVoiceModeShortcut] = useState<VoiceModeShortcutStatus | null>(null);
  const owner = useMemo(() => ({ active: false, refreshGeneration: 0, recentGeneration: 0 }), [platform]);

  const refresh = useCallback(async () => {
    if (!owner.active) return;
    const refreshGeneration = ++owner.refreshGeneration;
    const recentGeneration = ++owner.recentGeneration;
    const isCurrentRefresh = () => owner.active && refreshGeneration === owner.refreshGeneration;
    if (platform?.listVoiceInputDevices) {
      try {
        const result = await platform.listVoiceInputDevices();
        if (isCurrentRefresh()) {
          setDevices(result.ok ? result.devices : []);
          setDevicesMessage(result.ok ? null : result.message);
        }
      } catch (error) {
        logger.warn("[voice] input devices failed", error);
      }
    }
    if (isCurrentRefresh() && recentGeneration === owner.recentGeneration && platform?.getVoiceRecentDictations) {
      try {
        const nextRecent = await platform.getVoiceRecentDictations();
        if (isCurrentRefresh() && recentGeneration === owner.recentGeneration) setRecent(nextRecent);
      } catch (error) {
        logger.warn("[voice] recent dictations failed", error);
      }
    }
    if (isCurrentRefresh() && platform?.getVoiceModeShortcutStatus) {
      try {
        const nextShortcut = await platform.getVoiceModeShortcutStatus();
        if (isCurrentRefresh()) setVoiceModeShortcut(nextShortcut);
      } catch (error) {
        logger.warn("[voice] voice mode shortcut status failed", error);
      }
    }
  }, [owner, platform]);

  useEffect(() => {
    owner.active = true;
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      owner.active = false;
      owner.refreshGeneration++;
      window.removeEventListener("focus", onFocus);
    };
  }, [owner, refresh, refreshKey]);

  const clearRecent = useCallback(() => {
    if (!owner.active) return;
    void platform
      ?.clearVoiceRecentDictations?.()
      .then(() => {
        if (!owner.active) return;
        // Clear acknowledges a Main-owned mutation; every older in-flight history read is retired.
        owner.recentGeneration++;
        setRecent([]);
      })
      .catch((error: unknown) => logger.warn("[voice] clearing recent dictations failed", error));
  }, [owner, platform]);

  return { devices, devicesMessage, recent, voiceModeShortcut, clearRecent };
}
