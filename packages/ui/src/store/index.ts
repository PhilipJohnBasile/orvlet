/**
 * Zustand Store — general state management
 *
 * Needs to sync across windows through the BroadcastService broadcast.
 * Broadcast messages with the `state:` channel prefix indicate a state-synchronization message.
 */
import { readSafeLocalStorage, writeSafeLocalStorage } from "@/lib/browserEnvironment.js";
import type { CodePreviewSettings } from "@/lib/codePreviewSettings.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import {
  isTaskNotificationEnabled,
  isTaskNotificationSoundPreferenceEnabled,
  persistTaskNotificationEnabled,
  persistTaskNotificationSoundEnabled,
} from "@/lib/taskNotificationPreferences.js";
import {
  applyUiFontSizePx,
  loadUiFontSizePx,
  normalizeUiFontSizePx,
  UI_FONT_SIZE_STORAGE_KEY,
} from "@/lib/uiFontSize.js";
import type { BroadcastMessage, IBroadcastService } from "@orvlet/services";
import { create } from "zustand";
import type { Theme } from "../useTheme.js";
import {
  applyTheme,
  DEFAULT_THEME_PREFERENCE,
  normalizeThemePreference,
  readStoredPreferDimForSystemDark,
  resolveTheme,
  writeStoredPreferDimForSystemDark,
} from "../useTheme.js";

import {
  INTERFACE_MODE_STORAGE_KEY,
  normalizeInterfaceMode,
  type InterfaceMode,
} from "@/lib/interfaceMode.js";
import { logger } from "@/logger.js";

// v4 restructure: types and default values live in @/lib/codePreviewSettings.ts.
// So purely presentational components don't depend on the store; kept here as a re-export to preserve the import path.
export { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
export type { CodePreviewSettings } from "@/lib/codePreviewSettings.js";

export type LoginEntryAttemptStatus =
  | "requested"
  | "waiting"
  | "succeeded"
  | "cancelled"
  | "failed";

const CODE_PREVIEW_SETTINGS_KEY = "orvlet-code-preview-settings";
const PERFORMANCE_MODE_STORAGE_KEY = "orvlet-performance-mode";

function loadCodePreviewSettings(): CodePreviewSettings {
  try {
    const raw = readSafeLocalStorage(CODE_PREVIEW_SETTINGS_KEY);
    if (!raw) {
      return DEFAULT_CODE_PREVIEW_SETTINGS;
    }

    const parsed = JSON.parse(raw) as Partial<CodePreviewSettings>;
    return {
      ...DEFAULT_CODE_PREVIEW_SETTINGS,
      ...parsed,
      fontSizePx:
        typeof parsed.fontSizePx === "number"
          ? Math.min(20, Math.max(12, Math.round(parsed.fontSizePx)))
          : DEFAULT_CODE_PREVIEW_SETTINGS.fontSizePx,
      diffStyle: parsed.diffStyle === "split" ? "split" : "unified",
      diffIgnoreWhitespace: parsed.diffIgnoreWhitespace === true,
    };
  } catch {
    return DEFAULT_CODE_PREVIEW_SETTINGS;
  }
}

function loadPerformanceMode(): boolean {
  return readSafeLocalStorage(PERFORMANCE_MODE_STORAGE_KEY) === "true";
}

// ============================================================================
// State Definition
// ============================================================================

export interface OrvletState {
  /** Display detail preferences; does not change Agent authority or execution capacity. */
  interfaceMode: InterfaceMode;
  setInterfaceMode: (mode: InterfaceMode) => void;

  /** Current topic */
  theme: Theme;
  setTheme: (theme: Theme) => void;

  /** When theme is "system" and OS is dark, resolve to Dim instead of Dark. */
  preferDimForSystemDark: boolean;
  setPreferDimForSystemDark: (enabled: boolean) => void;

  /** Current language */
  locale: string;
  setLocale: (locale: string) => void;

  /** Code Preview Setup */
  codePreviewSettings: CodePreviewSettings;
  setCodePreviewSettings: (patch: Partial<CodePreviewSettings>) => void;

  /** The name of the UI root rem (px) */
  uiFontSizePx: number;
  setUiFontSizePx: (fontSizePx: number) => void;

  /** Is the performance mode activated? */
  performanceMode: boolean;
  setPerformanceMode: (enabled: boolean) => void;

  /** Whether to enable task notifications (desktop notifications; sound notifications are controlled by the subconnector) */
  notificationEnabled: boolean;
  setNotificationEnabled: (enabled: boolean) => void;

  /** Whether to enable the task notification sound (depends on the task notifications master switch) */
  notificationSoundEnabled: boolean;
  setNotificationSoundEnabled: (enabled: boolean) => void;


  /** An explicit request to open onboarding */
  onboardingDialogRequested: boolean | "migration" | "runtime" | "welcome-wizard" | "model";
  /** `"model"` opens the Your Mac first-model step (specs/onboarding.md, "Reopen the first-model card"). */
  requestOnboardingDialog: (entry?: "migration" | "runtime" | "welcome-wizard" | "model") => void;
  clearOnboardingDialogRequest: () => void;

  /** Whether the onboarding modal is currently open in this window (not broadcast). */
  onboardingDialogOpen: boolean;
  setOnboardingDialogOpen: (open: boolean) => void;
}

// ============================================================================
// The fields needed for radio — only changes to these fields are sent to other windows
// ============================================================================

const BROADCAST_FIELDS = new Set([
  "theme",
  "preferDimForSystemDark",
  "locale",
  "uiFontSizePx",
  "interfaceMode",
]);

type BroadcastField =
  | "theme"
  | "preferDimForSystemDark"
  | "locale"
  | "uiFontSizePx"
  | "interfaceMode";

/** Radio channel front */
const STATE_CHANNEL_PREFIX = "state:";

// ============================================================================
// Store Creating Factory
// ============================================================================

/**
 * create Zustand store, Connecting broadcasting services to synchronize the window status
 *
 * @param broadcastService - The broadcasting service. Desktop go to RPC, Web can be communicated no-op realized
 */
export function createOrvletStore(
  broadcastService: IBroadcastService,
  _options: {} = {},
) {
  /** Note: Updates from the radio are being applied, and the radio is no longer repeated (preventing cycles) */
  let applyingBroadcast = false;
  let cleanupSystemThemeListener: (() => void) | null = null;
  let syncSystemThemeListener = (_theme: Theme) => {};

  const useStore = create<OrvletState>()((set, get) => ({
    interfaceMode: normalizeInterfaceMode(readSafeLocalStorage(INTERFACE_MODE_STORAGE_KEY)),
    setInterfaceMode: (mode) => {
      const interfaceMode = normalizeInterfaceMode(mode);
      if (get().interfaceMode !== interfaceMode) {
        logger.debug("[InterfaceMode] Change the interface mode", {
          interfaceMode,
          source: applyingBroadcast ? "broadcast" : "local",
        });
      }
      writeSafeLocalStorage(INTERFACE_MODE_STORAGE_KEY, interfaceMode);
      set({ interfaceMode });
    },
    // Default to the system appearance, matching the initial theme applied before first paint; a preference
    // already saved in localStorage takes priority and is never overwritten.
    theme: normalizeThemePreference(
      (readSafeLocalStorage("orvlet-theme") as Theme) || DEFAULT_THEME_PREFERENCE,
    ),
    setTheme: (theme: Theme) => {
      const normalizedTheme = normalizeThemePreference(theme);
      writeSafeLocalStorage("orvlet-theme", normalizedTheme);
      syncSystemThemeListener(normalizedTheme);
      applyTheme(normalizedTheme, { preferDimForSystemDark: get().preferDimForSystemDark });

      set({ theme: normalizedTheme });
    },

    preferDimForSystemDark: readStoredPreferDimForSystemDark(),
    setPreferDimForSystemDark: (enabled: boolean) => {
      const normalized = enabled === true;
      writeStoredPreferDimForSystemDark(normalized);
      set({ preferDimForSystemDark: normalized });
      applyTheme(get().theme, { preferDimForSystemDark: normalized });
    },

    locale: "en-US",
    setLocale: (_requestedLocale: string) => {
      const locale = "en-US";
      writeSafeLocalStorage("orvlet-locale", locale);
      set({ locale });
    },

    codePreviewSettings: loadCodePreviewSettings(),
    setCodePreviewSettings: (patch: Partial<CodePreviewSettings>) =>
      set((state) => {
        const next = {
          ...state.codePreviewSettings,
          ...patch,
          fontSizePx:
            typeof patch.fontSizePx === "number"
              ? Math.min(20, Math.max(12, Math.round(patch.fontSizePx)))
              : state.codePreviewSettings.fontSizePx,
        };
        writeSafeLocalStorage(CODE_PREVIEW_SETTINGS_KEY, JSON.stringify(next));
        return { codePreviewSettings: next };
      }),

    uiFontSizePx: loadUiFontSizePx(),
    setUiFontSizePx: (fontSizePx: number) => {
      const normalizedFontSizePx = normalizeUiFontSizePx(fontSizePx);
      writeSafeLocalStorage(UI_FONT_SIZE_STORAGE_KEY, String(normalizedFontSizePx));
      applyUiFontSizePx(normalizedFontSizePx);
      set({ uiFontSizePx: normalizedFontSizePx });
    },

    performanceMode: loadPerformanceMode(),
    setPerformanceMode: (enabled: boolean) => {
      writeSafeLocalStorage(PERFORMANCE_MODE_STORAGE_KEY, enabled ? "true" : "false");
      set({ performanceMode: enabled });
    },

    notificationEnabled: isTaskNotificationEnabled(),
    setNotificationEnabled: (enabled: boolean) => {
      persistTaskNotificationEnabled(enabled);
      set({ notificationEnabled: enabled });
    },

    notificationSoundEnabled: isTaskNotificationSoundPreferenceEnabled(),
    setNotificationSoundEnabled: (enabled: boolean) => {
      persistTaskNotificationSoundEnabled(enabled);
      set({ notificationSoundEnabled: enabled });
    },


    onboardingDialogRequested: false,
    requestOnboardingDialog: (entry) => set({ onboardingDialogRequested: entry ?? true }),
    clearOnboardingDialogRequest: () => set({ onboardingDialogRequested: false }),

    onboardingDialogOpen: false,
    setOnboardingDialogOpen: (open: boolean) => set({ onboardingDialogOpen: open }),
  }));

  syncSystemThemeListener = (theme: Theme) => {
    cleanupSystemThemeListener?.();
    cleanupSystemThemeListener = null;

    if (theme !== "system" || typeof window === "undefined") {
      return;
    }

    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const handleSystemThemeChange = () => {
      if (useStore.getState().theme !== "system") {
        return;
      }

      // system Models require continuous subscription system bright changes, not just switching to system The moment is applied once.
      // Otherwise, when the user follows the system theme, DOM on dark class It doesn’t synchronize updates, it looks like “following the system fails.”
      applyTheme("system", {
        preferDimForSystemDark: useStore.getState().preferDimForSystemDark,
      });
    };

    if (typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", handleSystemThemeChange);
      cleanupSystemThemeListener = () => {
        mediaQuery.removeEventListener("change", handleSystemThemeChange);
      };
      return;
    }

    // Some of Electron / Chromium The portfolio still supports only the old version MediaQueryList listener API.
    // If only calls addEventListener, system Module cutting system topic will not receive any notification.
    mediaQuery.addListener(handleSystemThemeChange);
    cleanupSystemThemeListener = () => {
      mediaQuery.removeListener(handleSystemThemeChange);
    };
  };

  // Zustand v5 of setState in replace=true/false different recharges are used,
  // Before packing a layer and transmission replace, It will fall to strict types to incompatible signature branches.
  // Here it is changed to subscription status changes after re-sending, compared only the fields that really need to synchronize across the window, logic more intuitive, and also avoid re-load conflicts.
  useStore.subscribe((state, prevState) => {
    if (applyingBroadcast) {
      return;
    }

    for (const field of BROADCAST_FIELDS as Set<BroadcastField>) {
      if (state[field] === prevState[field]) {
        continue;
      }

      broadcastService.send({
        channel: `${STATE_CHANNEL_PREFIX}${field}`,
        payload: state[field],
      });
    }
  });

  // Watch broadcasts from other windows
  broadcastService.onMessage((msg: BroadcastMessage) => {
    if (!msg.channel.startsWith(STATE_CHANNEL_PREFIX)) return;

    const field = msg.channel.slice(STATE_CHANNEL_PREFIX.length) as BroadcastField;
    if (!BROADCAST_FIELDS.has(field)) return;

    applyingBroadcast = true;
    try {
      // Calling the corresponding setter, The side effects ( localStorage, DOM)Also implemented
      const state = useStore.getState();
      if (field === "theme" && typeof msg.payload === "string") {
        state.setTheme(msg.payload as Theme);
      } else if (field === "preferDimForSystemDark" && typeof msg.payload === "boolean") {
        state.setPreferDimForSystemDark(msg.payload);
      } else if (field === "locale" && typeof msg.payload === "string") {
        state.setLocale(msg.payload);
      } else if (
        field === "interfaceMode" &&
        (msg.payload === "office" || msg.payload === "coding")
      ) {
        state.setInterfaceMode(normalizeInterfaceMode(msg.payload));
      } else if (field === "uiFontSizePx" && typeof msg.payload === "number") {
        state.setUiFontSizePx(msg.payload);
      }
    } finally {
      applyingBroadcast = false;
    }
  });

  syncSystemThemeListener(useStore.getState().theme);
  applyTheme(useStore.getState().theme, {
    preferDimForSystemDark: useStore.getState().preferDimForSystemDark,
  });
  applyUiFontSizePx(useStore.getState().uiFontSizePx);
  document.documentElement.classList.toggle(
    "dark",
    resolveTheme(useStore.getState().theme, {
      preferDimForSystemDark: useStore.getState().preferDimForSystemDark,
    }) !== "light",
  );

  return useStore;
}

export type OrvletStore = ReturnType<typeof createOrvletStore>;
