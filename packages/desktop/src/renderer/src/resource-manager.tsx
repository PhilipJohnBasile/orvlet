import { createRoot } from "react-dom/client";
import type { ResourceUsageSnapshot, StorageManagementBridge } from "@orvlet/shared";
import "@orvlet/ui/styles.css";
import {
  ResourceManagerApp,
  OrvletIntlProvider,
  applyUiFontSizePx,
  loadUiFontSizePx,
  subscribeToUiFontSizeStorageChanges,
} from "@orvlet/ui";

declare global {
  interface Window {
    resourceManager?: {
      getSnapshot: () => Promise<ResourceUsageSnapshot>;
      setSamplingActive: (active: boolean) => void;
      storage?: StorageManagementBridge;
    };
  }
}

type Theme = "light" | "dim" | "dark" | "orvlet-light" | "orvlet-dim" | "orvlet-dark" | "system";

function resolveTheme(theme: Theme): "light" | "dim" | "dark" {
  if (theme === "system") {
    if (!window.matchMedia("(prefers-color-scheme: dark)").matches) return "light";
    return localStorage.getItem("orvlet-prefer-dim-for-system-dark") === "true" ? "dim" : "dark";
  }
  if (theme === "dim" || theme === "orvlet-dim") return "dim";
  return theme === "dark" || theme === "orvlet-dark" ? "dark" : "light";
}

function applyResourceManagerTheme(): void {
  const savedTheme = (localStorage.getItem("orvlet-theme") as Theme | null) ?? "system";
  const resolvedTheme = resolveTheme(savedTheme);
  const appliedTheme =
    savedTheme === "system"
      ? resolvedTheme === "dim"
        ? "orvlet-dim"
        : resolvedTheme === "dark"
          ? "orvlet-dark"
          : "orvlet-light"
      : savedTheme === "dark"
        ? "orvlet-dark"
        : savedTheme === "dim"
          ? "orvlet-dim"
          : savedTheme === "light"
            ? "orvlet-light"
            : savedTheme;
  document.documentElement.classList.toggle("dark", resolvedTheme !== "light");
  document.documentElement.classList.toggle("theme-orvlet-light", appliedTheme === "orvlet-light");
  document.documentElement.classList.toggle("theme-orvlet-dim", appliedTheme === "orvlet-dim");
  document.documentElement.classList.toggle("theme-orvlet-dark", appliedTheme === "orvlet-dark");
  document.documentElement.setAttribute("data-theme-appearance", resolvedTheme);
}

applyResourceManagerTheme();
// The Resource Manager does not create the main window's Zustand store; text-ui-* cannot automatically obtain the persistence standard.
// The first screen shown in the application synchronizes storage events on subsequent runs and does not change html font-size or access the business Host.
applyUiFontSizePx(loadUiFontSizePx());
subscribeToUiFontSizeStorageChanges();

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    // The main window's language preference uses localStorage, not settingService, avoiding RPC for a separate window.
    <OrvletIntlProvider>
      <ResourceManagerApp
        setSamplingActive={window.resourceManager?.setSamplingActive}
        getSnapshot={
          window.resourceManager ? () => window.resourceManager!.getSnapshot() : undefined
        }
        storage={window.resourceManager?.storage}
      />
    </OrvletIntlProvider>,
  );
}
