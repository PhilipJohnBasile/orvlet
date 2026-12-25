/**
 * Account steps stay with the user (specs/browser-account-actions-v153-row-1374.md). Main holds a
 * sensitive browser command before it acts, keeps a one-use challenge in memory and runs the same
 * command later only when the agent's broker returns that challenge after the user allowed it and the
 * page, the command and its owner still match. Main owns no task or approval state; a restart drops
 * every pending challenge (fail closed). The classifier, the decision and the challenge store are
 * shared with the CLI's headless browser (`@orvlet/shared/browser-account-action-*`); this file only
 * reads the facts from a ControlledView.
 */
import type { BrowserCommand, BrowserCommandResult } from "@orvlet/shared";
import {
  accountActionClassifierScript,
  accountActionTargetSpec,
  readAccountActionFacts,
  type AccountActionFacts,
  type AccountActionTargetSpec,
} from "@orvlet/shared/browser-account-action-classifier";
import {
  BrowserAccountActionGate,
  browserAccountActionUncheckedResult,
  decideBrowserAccountAction,
  type BrowserAccountActionContext,
} from "@orvlet/shared/browser-account-action-gate";
import type { ControlledView } from "./browserCommandTypes.js";

export type { BrowserAccountActionContext } from "@orvlet/shared/browser-account-action-gate";

/** Classifies a locator target in its frame; provided by the in-app Playwright locator session. */
export type LocatorAccountActionClassifier = (
  view: ControlledView,
  spec: Extract<AccountActionTargetSpec, { by: "locator" }>,
) => Promise<AccountActionFacts>;

/** The process gate shared by the in-app browser and "Your Chrome". */
export const browserAccountActionGate = new BrowserAccountActionGate();

type HeldResult = Omit<BrowserCommandResult, "elapsedMs">;

async function classifyTarget(
  view: ControlledView,
  spec: AccountActionTargetSpec,
  locatorClassifier: LocatorAccountActionClassifier | undefined,
): Promise<AccountActionFacts> {
  if (spec.by === "locator") {
    if (!locatorClassifier) {
      // No locator session here: judge by the page as a whole, which is never less strict.
      return readAccountActionFacts(
        await view.webContents.executeJavaScript(accountActionClassifierScript({ by: "document", action: "script" })),
      );
    }
    return locatorClassifier(view, spec);
  }
  return readAccountActionFacts(await view.webContents.executeJavaScript(accountActionClassifierScript(spec)));
}

/**
 * The top document's identity from the browser itself (the main frame's loader id changes with every
 * navigation and cannot be set by page script); the page-provided id is only a fallback.
 */
async function documentIdentity(view: ControlledView): Promise<string | undefined> {
  try {
    const tree = (await view.cdp.send("Page.getFrameTree")) as { frameTree?: { frame?: { loaderId?: unknown } } };
    const loaderId = tree.frameTree?.frame?.loaderId;
    return typeof loaderId === "string" && loaderId ? `loader:${loaderId}` : undefined;
  } catch {
    return undefined;
  }
}

async function classify(
  view: ControlledView,
  spec: AccountActionTargetSpec,
  locatorClassifier: LocatorAccountActionClassifier | undefined,
): Promise<AccountActionFacts> {
  const facts = await classifyTarget(view, spec, locatorClassifier);
  if (!facts.sensitive) return facts;
  const documentId = await documentIdentity(view);
  return documentId ? { ...facts, documentId } : facts;
}

/**
 * Checks one command before it acts. Undefined: run it. A result: do not run it (held with a
 * challenge, held where nobody can approve, stale after an approval, or not checkable).
 */
export async function checkBrowserAccountAction(
  view: ControlledView,
  command: BrowserCommand,
  context: BrowserAccountActionContext | undefined,
  locatorClassifier?: LocatorAccountActionClassifier,
): Promise<HeldResult | undefined> {
  const spec = accountActionTargetSpec(command);
  if (!spec) return undefined;
  let facts: AccountActionFacts;
  try {
    facts = await classify(view, spec, locatorClassifier);
  } catch (error) {
    return browserAccountActionUncheckedResult(error);
  }
  return decideBrowserAccountAction(command, facts, context, browserAccountActionGate);
}
