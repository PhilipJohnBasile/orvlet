// Agent browser permissions at the node_repl broker (specs/browser-use.md, "Agent browser
// permissions"; row 1806). Every browser command the agent sends passes here after the web domain
// policy: Block refuses Browse, Download and Upload for the site; "Requires approval" asks the user
// once per Download or Upload step (Browse is asked by the js call's own approval); "Always allow"
// runs. The settings file is read for every command, so a change applies to the next step.
import type { BrowserSiteActivity, LoadedBrowserAgentPermissions } from "@orvlet/core";
import {
  blockedBrowserAgentMessage,
  browserAgentEffectOf,
  browserWriteStepOf,
  isLocalDevHost,
  resolveBrowserAgentSetting,
  type BrowserAgentAction,
} from "@orvlet/shared/browser-agent-permissions";

const STEP_TEXT: Record<Exclude<BrowserAgentAction, "browse">, { kind: string; step: string }> = {
  download: { kind: "agent-download", step: "download a file" },
  upload: { kind: "agent-upload", step: "upload a file" },
};

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Clicks and typing on an external page are re-checked by the safety reviewer (row 1771), in every
 * permission mode, when the approval reviewer is on in an automatic mode (Auto-approve low risk or
 * Auto-review): it approves a low-risk step, refuses a clear conflict and escalates the rest to the
 * user. Local development servers and project files are not external. Throws when the step is not
 * allowed. With the reviewer off or only suggesting, the `js` call's own approval governs.
 */
export async function reviewExternalWriteStep(input: {
  command: { method: string; tabId?: string; [key: string]: unknown };
  sessionId: string;
  ownerSessionId: string;
  activity: BrowserSiteActivity;
  signal: AbortSignal;
  reviewerMode: () => Promise<string>;
}): Promise<void> {
  const step = browserWriteStepOf(input.command);
  if (!step) return;
  const tabId = typeof input.command.tabId === "string" ? input.command.tabId : undefined;
  const tabOrigin =
    (tabId ? input.activity.tabOrigin(input.ownerSessionId, tabId) : undefined) ?? input.activity.lastTabOrigin(input.ownerSessionId);
  const host = hostOf(tabOrigin);
  // Not an external page: a local development server, a project file or a page that is not http(s).
  if (tabOrigin && (!host || isLocalDevHost(host))) return;
  const mode = await input.reviewerMode();
  if (mode !== "auto_low_risk" && mode !== "auto_review") return;
  const approver = input.activity.accountActionApprover(input.sessionId);
  if (!approver?.review) {
    throw new Error(`A ${step} on ${host ?? "an outside page"} needs the safety reviewer, and no review can be asked here. It was not run.`);
  }
  const verdict = await approver.review({ kind: "agent-write", origin: tabOrigin ?? "an outside page", target: "", step }, input.signal);
  if (!verdict.allowed) throw new Error(`The ${step} on ${host ?? "an outside page"} was not allowed (${verdict.reason}). It was not run.`);
}

/** Throws when the user's browser permissions refuse this command (or the user denied the ask). */
export async function enforceBrowserAgentPermission(input: {
  command: { method: string; tabId?: string; [key: string]: unknown };
  sessionId: string;
  ownerSessionId: string;
  activity: BrowserSiteActivity;
  signal: AbortSignal;
  load: () => Promise<LoadedBrowserAgentPermissions>;
}): Promise<void> {
  const effect = browserAgentEffectOf(input.command);
  if (!effect) return;
  const loaded = await input.load();
  const tabId = typeof input.command.tabId === "string" ? input.command.tabId : undefined;
  const tabOrigin =
    (tabId ? input.activity.tabOrigin(input.ownerSessionId, tabId) : undefined) ?? input.activity.lastTabOrigin(input.ownerSessionId);
  const host = effect.action === "browse" ? hostOf(effect.url) : hostOf(tabOrigin);
  if (loaded.error) {
    // An unreadable file never loosens anything: downloads and uploads stop, Browse follows the task's approvals.
    if (effect.action === "browse") return;
    throw new Error(`${loaded.error} Downloads and uploads are blocked until it is fixed or removed.`);
  }
  const setting = resolveBrowserAgentSetting(loaded.permissions, effect.action, host);
  if (setting === "allow") return;
  if (setting === "block") throw new Error(blockedBrowserAgentMessage(effect.action, host ?? "this site"));
  if (effect.action === "browse") return;
  const approver = input.activity.accountActionApprover(input.sessionId);
  // Full access and Turbo are the user's choice not to be asked; Block above still applies.
  if (approver?.mode === "yolo" || approver?.mode === "turbo") return;
  if (!approver) {
    throw new Error(`A ${effect.action} on ${host ?? "this site"} needs your approval (Settings > Browser), and no approval can be asked here. It was not run.`);
  }
  const text = STEP_TEXT[effect.action];
  const allowed = await approver.ask(
    { kind: text.kind, origin: tabOrigin ?? `https://${host ?? "unknown"}`, target: "", step: text.step },
    input.signal,
  );
  if (!allowed) throw new Error(`The user did not allow this ${effect.action} on ${host ?? "this site"}. It was not run.`);
}
