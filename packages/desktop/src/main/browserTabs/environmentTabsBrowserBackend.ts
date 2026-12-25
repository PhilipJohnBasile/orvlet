// The Browser tool's view of the environment-owned tabs (specs/environment-browser-tabs.md, row 3028).
// The in-task Browser tool drives the same registry the paired devices see — open a tab, navigate,
// evaluate, frame, close — with no new browser: the pages live in the pinned headless Chrome the
// registry already owns. Tabs belong to this Mac, so a task ending never closes them, and while a
// device holds a tab's control lease the agent's open/navigate still work (the device sees them).
import type { BrowserCommand, BrowserCommandResult, BrowserErrorCode, BrowserTabSummary } from "@orvlet/shared";
import {
  ENVIRONMENT_TABS_BROWSER_ID_PREFIX,
  buildEnvironmentTabsDescriptor,
} from "@orvlet/shared/browser-use/environment-tabs";
import type { EnvironmentBrowserTabs } from "@orvlet/shared/environment-browser-tabs";
import { delay } from "../realChrome/userChromeSupport.js";

/** The pinned headless Chrome context opens pages at the Playwright default viewport. */
const ENVIRONMENT_TABS_VIEWPORT = { width: 1280, height: 720 };

/** Commands the registry's agent operations genuinely carry out; everything else says so plainly. */
const SUPPORTED_METHODS = new Set([
  "list", "newTab", "navigate", "evaluate", "screenshot", "close", "listUserTabs",
  "nameSession", "turnEnded", "cancelRequest", "capabilities", "finalize", "finalizeTabs",
  "markDeliverable", "markHandoff", "closeSession", "playwrightWaitForTimeout",
]);

export interface EnvironmentTabsExecuteInput {
  browserId: string;
  browserGeneration?: number;
  sessionId: string;
  command: BrowserCommand;
  signal?: AbortSignal;
}

export interface EnvironmentTabsBrowserBackend {
  /** The stable id of this backend (the registry is one per Mac). */
  readonly browserId: string;
  descriptors(): ReturnType<typeof buildEnvironmentTabsDescriptor>[];
  owns(browserId: string | undefined): boolean;
  execute(input: EnvironmentTabsExecuteInput): Promise<BrowserCommandResult>;
}

export function createEnvironmentTabsBrowserBackend(
  registry: () => EnvironmentBrowserTabs | undefined,
): EnvironmentTabsBrowserBackend {
  const browserId = `${ENVIRONMENT_TABS_BROWSER_ID_PREFIX}main`;
  const generation = 0;
  // Which tab each task last opened or navigated; the tabs themselves stay shared with devices.
  const activeTabBySession = new Map<string, string>();
  const summary = (tab: { id: string; url: string; title: string }): BrowserTabSummary => ({
    tabId: tab.id,
    url: tab.url,
    title: tab.title,
    viewport: { ...ENVIRONMENT_TABS_VIEWPORT },
  });
  const meta = (tabs: EnvironmentBrowserTabs, tabId?: string) => ({
    browserUse: true as const,
    backendType: "cdp" as const,
    browserId,
    browserGeneration: generation,
    openTabIds: tabs.list().map((tab) => tab.id),
    ...(tabId ? { tabId } : {}),
  });
  const failure = (code: BrowserErrorCode, message: string): BrowserCommandResult => ({
    ok: false,
    error: { code, message, sideEffect: "none" },
    elapsedMs: 0,
  });

  return {
    browserId,
    descriptors() {
      return registry() ? [buildEnvironmentTabsDescriptor(browserId, generation)] : [];
    },
    owns(id: string | undefined): boolean {
      return typeof id === "string" && id.startsWith(ENVIRONMENT_TABS_BROWSER_ID_PREFIX);
    },
    async execute(input: EnvironmentTabsExecuteInput): Promise<BrowserCommandResult> {
      const startedAt = Date.now();
      const tabs = registry();
      const withElapsed = (result: BrowserCommandResult): BrowserCommandResult => ({ ...result, elapsedMs: Date.now() - startedAt });
      if (!tabs || input.browserId !== browserId) {
        return withElapsed(failure("backend_unavailable", "The environment browser tabs are not available right now. Call agent.browsers.list() again."));
      }
      const command = input.command;
      if (!SUPPORTED_METHODS.has(command.method)) {
        return withElapsed(failure("capability_unsupported", `Browser command '${command.method}' is not available in the environment tabs (they carry open, navigate, evaluate, frame and close).`,));
      }
      const resolveTabId = (requested: string | undefined): string | null =>
        requested ?? activeTabBySession.get(input.sessionId) ?? tabs.list().at(-1)?.id ?? null;
      try {
        switch (command.method) {
          case "list":
            return withElapsed({ ok: true, tabs: tabs.list().map(summary), meta: meta(tabs), elapsedMs: 0 });
          case "newTab": {
            const opened = await tabs.openBlank("agent");
            activeTabBySession.set(input.sessionId, opened.id);
            return withElapsed({ ok: true, tab: summary(opened), meta: meta(tabs, opened.id), elapsedMs: 0 });
          }
          case "navigate": {
            const tabId = resolveTabId(command.tabId);
            if (!tabId) return withElapsed(failure("backend_unavailable", "Open a tab first: the environment tabs have nothing to navigate."));
            const moved = await tabs.agentNavigate(tabId, command.url);
            if ("refused" in moved) {
              return withElapsed(failure("navigation_blocked", "Only http and https addresses can be opened in the environment tabs."));
            }
            activeTabBySession.set(input.sessionId, moved.id);
            return withElapsed({ ok: true, tab: summary(moved), meta: meta(tabs, moved.id), elapsedMs: 0 });
          }
          case "evaluate": {
            const tabId = resolveTabId(command.tabId);
            if (!tabId) return withElapsed(failure("backend_unavailable", "Open a tab first: the environment tabs have nothing to evaluate."));
            const value = await tabs.agentEvaluate(tabId, command.expression);
            const view = tabs.list().find((tab) => tab.id === tabId);
            return withElapsed({ ok: true, value, ...(view ? { tab: summary(view) } : {}), meta: meta(tabs, tabId), elapsedMs: 0 });
          }
          case "screenshot": {
            if (command.ref || command.clip || command.fullPage) {
              return withElapsed(failure("capability_unsupported", "The environment tabs capture the visible page; element, region and full-page screenshots are not available there."));
            }
            const tabId = resolveTabId(command.tabId);
            if (!tabId) return withElapsed(failure("backend_unavailable", "Open a tab first: the environment tabs have nothing to capture."));
            const frame = await tabs.agentFrame(tabId);
            return withElapsed({ ok: true, image: { base64: Buffer.from(frame).toString("base64"), mimeType: "image/png" }, meta: meta(tabs, tabId), elapsedMs: 0 });
          }
          case "close": {
            const tabId = resolveTabId(command.tabId);
            if (tabId) {
              await tabs.close(tabId);
              if (activeTabBySession.get(input.sessionId) === tabId) activeTabBySession.delete(input.sessionId);
            }
            return withElapsed({ ok: true, meta: meta(tabs), elapsedMs: 0 });
          }
          case "listUserTabs":
            return withElapsed({ ok: true, userTabs: [], meta: meta(tabs), elapsedMs: 0 });
          case "closeSession":
            // The tabs belong to this Mac: ending a task leaves them open for the user and devices.
            activeTabBySession.delete(input.sessionId);
            return withElapsed({ ok: true, meta: meta(tabs), elapsedMs: 0 });
          case "playwrightWaitForTimeout": {
            const completed = await delay(command.timeoutMs, input.signal);
            return withElapsed(
              completed
                ? { ok: true, meta: meta(tabs), elapsedMs: 0 }
                : { ok: false, error: { code: "cancelled", message: "Browser command cancelled" }, elapsedMs: 0 },
            );
          }
          default:
            // nameSession / turnEnded / cancelRequest / capabilities / finalize / finalizeTabs /
            // markDeliverable / markHandoff carry no per-tab meaning here; acknowledge them.
            return withElapsed({ ok: true, meta: meta(tabs), elapsedMs: 0 });
        }
      } catch (error) {
        return withElapsed({
          ok: false,
          error: {
            code: input.signal?.aborted ? "cancelled" : "execution_error",
            message: error instanceof Error ? error.message : String(error),
            ...(input.signal?.aborted ? { sideEffect: "none" as const } : { sideEffect: "uncertain" as const }),
          },
          elapsedMs: Date.now() - startedAt,
        });
      }
    },
  };
}
