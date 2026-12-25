import { randomUUID } from "node:crypto";
import {
  browserCommandResultSchema,
  type BrowserAttentionLease,
  type BrowserBackendDescriptor,
  type BrowserClientMode,
  type BrowserCommand,
  type OrvletBrowserAmbientContext,
} from "@orvlet/shared";

export interface BrowserAmbientContextExecutor {
  list(input: {
    requestId: string;
    sessionId: string;
    turnId?: string;
    workspaceKey: string;
    workspacePath: string;
    workspaceIdentity?: string;
    remoteSessionId?: string;
    clientMode: BrowserClientMode;
    sessionContext: "live" | "cached";
  }): Promise<BrowserBackendDescriptor[]>;
  execute(input: {
    requestId: string;
    browserId?: string;
    browserGeneration?: number;
    sessionId: string;
    turnId?: string;
    workspaceKey: string;
    workspacePath: string;
    workspaceIdentity?: string;
    remoteSessionId?: string;
    clientMode: BrowserClientMode;
    sessionContext: "live" | "cached";
    command: BrowserCommand;
    /** A held account step the user allowed (specs/browser-account-actions-v153-row-1374.md). */
    accountActionApproval?: { challengeId: string };
    /**
     * The validated attention lease of an enrolled supervised session (specs/browser-use.md,
     * "Attention supervision (row 1531)"); Main rechecks it at actuation.
     */
    attentionLease?: BrowserAttentionLease;
  }): Promise<{ ok: boolean; [key: string]: unknown }>;
}

interface BrowserAmbientContextTarget {
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  clientMode?: BrowserClientMode;
}

function sanitizeAmbientUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const url = new URL(rawUrl);
    if (!["about:", "http:", "https:"].includes(url.protocol)) return undefined;
    url.username = "";
    url.password = "";
    const value = url.toString();
    return value.length <= 4096 ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Read-only provider ambient state. Returns undefined on failure; must not let the browser UI block the real prompt.
 */
export async function collectBrowserAmbientContext(
  executor: BrowserAmbientContextExecutor | undefined,
  target: BrowserAmbientContextTarget,
): Promise<OrvletBrowserAmbientContext | undefined> {
  if (!executor) return undefined;
  const workspaceKey = target.workspaceIdentity?.trim() || target.workspacePath;
  const clientMode = target.clientMode ?? "desktop-continuous";
  const common = {
    sessionId: target.sessionId,
    workspaceKey,
    workspacePath: target.workspacePath,
    ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
    ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
    clientMode,
    sessionContext: "live" as const,
  };

  try {
    const descriptors = await executor.list({
      requestId: randomUUID(),
      ...common,
    });
    const browser = descriptors.find((candidate) => candidate.type === "iab");
    if (!browser) return undefined;

    const [controlledOutcome, userOutcome] = await Promise.allSettled([
      executor.execute({
        requestId: randomUUID(),
        browserId: browser.id,
        browserGeneration: browser.generation,
        ...common,
        command: { method: "list" },
      }),
      executor.execute({
        requestId: randomUUID(),
        browserId: browser.id,
        browserGeneration: browser.generation,
        ...common,
        command: { method: "listUserTabs" },
      }),
    ]);
    const controlled =
      controlledOutcome.status === "fulfilled"
        ? browserCommandResultSchema.safeParse(controlledOutcome.value)
        : undefined;
    const users =
      userOutcome.status === "fulfilled"
        ? browserCommandResultSchema.safeParse(userOutcome.value)
        : undefined;
    const controlledTabs =
      controlled?.success && controlled.data.ok ? (controlled.data.tabs ?? []) : [];
    const userTabs = users?.success && users.data.ok ? (users.data.userTabs ?? []) : [];
    const tabIds = new Set([
      ...controlledTabs.map((tab) => tab.tabId),
      ...userTabs.map((tab) => tab.id),
    ]);
    if (tabIds.size === 0) return undefined;

    // An explicit finalize page belongs to user tabs; a handoff lacking finalize still belongs to controlled tabs.
    // Both classes must enter ambient state; otherwise the next round's tabs.list() will be empty and misjudged as browsing.
    const currentControlled = controlledTabs.find((tab) => tab.active);
    const currentUrl = sanitizeAmbientUrl(
      currentControlled?.url ?? userTabs[0]?.url ?? controlledTabs.at(-1)?.url,
    );
    return {
      tabCount: tabIds.size,
      ...(currentUrl ? { currentUrl } : {}),
    };
  } catch {
    return undefined;
  }
}
