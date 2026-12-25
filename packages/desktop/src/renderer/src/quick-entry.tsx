// Quick Entry panel page (specs/desktop-windows.md, section 3). No service connection: it talks to
// Main only through the Quick Entry calls of the preload bridge.
import { createRoot } from "react-dom/client";
import "@orvlet/ui/styles.css";
import {
  OrvletIntlProvider,
  QuickEntryPanel,
  applyUiFontSizePx,
  loadUiFontSizePx,
} from "@orvlet/ui";

type Theme = "light" | "dim" | "dark" | "orvlet-light" | "orvlet-dim" | "orvlet-dark" | "system";

function applyQuickEntryTheme(): void {
  const saved = (localStorage.getItem("orvlet-theme") as Theme | null) ?? "system";
  const preferDimForSystemDark = localStorage.getItem("orvlet-prefer-dim-for-system-dark") === "true";
  const resolved =
    saved === "system"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
        ? preferDimForSystemDark
          ? "dim"
          : "dark"
        : "light"
      : saved === "dim" || saved === "orvlet-dim"
        ? "dim"
        : saved === "dark" || saved === "orvlet-dark"
          ? "dark"
          : "light";
  document.documentElement.classList.toggle("dark", resolved !== "light");
  document.documentElement.classList.toggle("theme-orvlet-light", resolved === "light");
  document.documentElement.classList.toggle("theme-orvlet-dim", resolved === "dim");
  document.documentElement.classList.toggle("theme-orvlet-dark", resolved === "dark");
  document.documentElement.setAttribute("data-theme-appearance", resolved);
}

applyQuickEntryTheme();
applyUiFontSizePx(loadUiFontSizePx());
window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyQuickEntryTheme);

const isMac = navigator.userAgent.includes("Mac");
const bridge = window.orvlet;
const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <OrvletIntlProvider>
      <QuickEntryPanel
        isMac={isMac}
        getTarget={() => bridge.getQuickEntryTarget()}
        onShown={(callback) => {
          // The panel is kept loaded; each new Quick Entry refreshes it (and re-reads the theme).
          return bridge.onQuickEntryAvailable(() => {
            applyQuickEntryTheme();
            callback();
          });
        }}
        submit={(text, mode, preset, image) => bridge.submitQuickEntry(text, mode, preset, image)}
        getPresets={() => bridge.getQuickEntryPresets()}
        getContext={() => bridge.getQuickEntryContext()}
        openWaiting={() => bridge.openQuickEntryWaiting()}
        conversation={{
          get: () => bridge.getQuickEntryConversation(),
          onChange: (callback) => bridge.onQuickEntryConversation(callback),
          action: (action) => bridge.quickEntryConversationAction(action),
        }}
        close={() => bridge.closeQuickEntry()}
        voice={{
          getVoiceStatus: (language) => bridge.getVoiceStatus(language),
          requestVoicePermission: (kind) => bridge.requestVoicePermission(kind),
          openVoicePrivacySettings: (kind) => bridge.openVoicePrivacySettings(kind),
          startVoiceDictation: () => bridge.startVoiceDictation(),
          stopVoiceDictation: (sessionId) => bridge.stopVoiceDictation(sessionId),
          cancelVoiceDictation: (sessionId) => bridge.cancelVoiceDictation(sessionId),
          getVoicePreferences: () => bridge.getVoicePreferences(),
          onVoiceDictationEvent: (callback) => bridge.onVoiceDictationEvent(callback),
        }}
      />
    </OrvletIntlProvider>,
  );
}
