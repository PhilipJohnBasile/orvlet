import type { TaskChatMessage as ChatMessage } from "@/lib/taskChatMessageTypes.js";
import { shouldExposeE2EStoreBridge } from "@/lib/e2eStoreBridge.js";
import type { IOrvletAgentService } from "@orvlet/services";
import type { TaskListE2EActions } from "@/lib/taskListE2EActions.js";
import { useEffect } from "react";

// Type declaration for Vite-injected import.meta.env
declare global {
  interface ImportMeta {
    env: { PROD: boolean; DEV: boolean; [key: string]: unknown };
  }
}

/**
 * E2E tests can invoke the action collection via window.__testActions.
 * Register only in non-production environments to avoid leaking into production.
 */
export interface TestActions extends TaskListE2EActions {
  /** Get the current topic */
  getTheme: () => string;
  /** Set up the theme */
  setTheme: (theme: "light" | "dim" | "dark" | "orvlet-light" | "orvlet-dim" | "orvlet-dark" | "system") => void;
  /** Get the current language; used only for cross-language display E2E. */
  getLocale: () => "zh-CN" | "en-US";
  /** Set the current language; used only for cross-language display E2E. */
  setLocale: (locale: "zh-CN" | "en-US") => void;
  /** Inject a mock message for chat display. */
  setChatMessages: (messages: ChatMessage[]) => void;
  /** Get the current number of mock messages. */
  getChatMessageCount: () => number;
  /** E2E through the real orvletAgentService: view the plugins overview */
  getPluginsOverview: IOrvletAgentService["getPluginsOverview"];
  /** E2E through the real orvletAgentService: add marketplace */
  addPluginMarketplace: IOrvletAgentService["addPluginMarketplace"];
  /** E2E through the real orvletAgentService: refresh marketplace */
  updatePluginMarketplace: IOrvletAgentService["updatePluginMarketplace"];
  /** E2E through the real orvletAgentService: install marketplace plugin */
  installPlugin: IOrvletAgentService["installPlugin"];
  /** E2E through the real orvletAgentService: integrate the plugins discovery */
  listPlugins: IOrvletAgentService["listPlugins"];
  /** E2E through the real orvletAgentService: query the Workspace/Session plugin catalog */
  getPluginReferenceCatalog: IOrvletAgentService["getPluginReferenceCatalog"];
}

declare global {
  interface Window {
    __testActions?: TestActions;
  }
}

/**
 * Tests the actions registered on window.__testActions.
 * Only registered when import.meta.env.PROD is true (the Vite environment).
 */
export function useTestActions(actions: TestActions) {
  useEffect(() => {
    // E2E for the production renderer also requires a service entry; it is enabled only by the dedicated service bridge switch to avoid leaking into normal bundles.
    if (import.meta.env.PROD && !shouldExposeE2EStoreBridge()) return;
    window.__testActions = actions;
    return () => {
      actions.releaseTaskMembershipRefreshHold();
      delete window.__testActions;
    };
  }, [actions]);
}
