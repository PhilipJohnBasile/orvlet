// Account steps stay with the user in the CLI's headless browser
// (specs/browser-account-actions-v153-row-1374.md, "The CLI's headless browser"). The same
// classifier, decision and challenge rules as the desktop's Main, read from a Playwright page before
// the managed executor acts. The page script reads tag names, attributes, forms and labels only,
// never a field's value.
import type { BrowserCommand, BrowserControlExecuteInput } from "@orvlet/contracts";
import type { Page } from "playwright-core";
import {
  ACCOUNT_ACTION_CLASSIFIER_SOURCE,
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
  type BrowserAccountActionHeldResult,
} from "@orvlet/shared/browser-account-action-gate";
import { evaluatePage } from "./playwright-command.js";
import { resolveSnapshotElement } from "./snapshot.js";

const CLASSIFY_BUDGET_MS = 3_000;

type ElementClassifier = (element: Element, spec: { action: string }) => unknown;

/**
 * Playwright sends a page function to the page as its source text (`String(fn)`) and calls it there
 * with the element and the argument. The classifier exists only as source, one copy for every
 * backend, so this function object carries that source as its text. It never runs in Node.
 */
const classifyElementInPage: ElementClassifier = Object.defineProperty(
  (): never => {
    throw new Error("The account step classifier runs only in the page.");
  },
  "toString",
  { value: () => ACCOUNT_ACTION_CLASSIFIER_SOURCE },
);

type ScriptTarget = Extract<AccountActionTargetSpec, { by: "point" | "focus" | "document" }>;

/** A point, the focused element or the whole document, in the main frame (CSP does not apply). */
async function classifyByScript(page: Page, spec: ScriptTarget): Promise<AccountActionFacts> {
  return readAccountActionFacts(
    await evaluatePage(page, accountActionClassifierScript(spec), "string", undefined, CLASSIFY_BUDGET_MS),
  );
}

async function classifyTarget(page: Page, spec: AccountActionTargetSpec): Promise<AccountActionFacts> {
  switch (spec.by) {
    case "ref": {
      // The element the snapshot kept for this ref; a detached one makes the command itself fail.
      const element = await resolveSnapshotElement(page, spec.ref);
      if (!element) return { sensitive: false, unresolved: true };
      return readAccountActionFacts(await element.evaluate(classifyElementInPage, { action: spec.action }));
    }
    case "locator": {
      const locator = page.locator(spec.selector);
      if ((await locator.count()) === 1) {
        const element = await locator.elementHandle({ timeout: CLASSIFY_BUDGET_MS });
        if (element) {
          try {
            return readAccountActionFacts(await element.evaluate(classifyElementInPage, { action: spec.action }));
          } finally {
            await element.dispose().catch(() => undefined);
          }
        }
      }
      // No single match yet: judge the page as a whole, never less strict than one element.
      const whole = await classifyByScript(page, { by: "document", action: "script" });
      return whole.sensitive ? { ...whole, kind: "account-form-submit", step: "act on" } : whole;
    }
    default:
      return classifyByScript(page, spec);
  }
}

/**
 * The top document's identity from the browser itself (the main frame's loader id changes with every
 * navigation and cannot be set by page script); the page-provided id is only a fallback.
 */
async function documentIdentity(page: Page): Promise<string | undefined> {
  const client = await page
    .context()
    .newCDPSession(page)
    .catch(() => undefined);
  if (!client) return undefined;
  try {
    const tree = (await client.send("Page.getFrameTree")) as { frameTree?: { frame?: { loaderId?: unknown } } };
    const loaderId = tree.frameTree?.frame?.loaderId;
    return typeof loaderId === "string" && loaderId ? `loader:${loaderId}` : undefined;
  } catch {
    return undefined;
  } finally {
    await client.detach().catch(() => undefined);
  }
}

/**
 * Checks one page command before the managed executor runs it. Undefined: run it. A result: do not
 * run it (held with a challenge, stale after an approval, or not checkable).
 */
async function checkManagedBrowserAccountAction(
  page: Page,
  command: BrowserCommand,
  context: BrowserAccountActionContext,
  gate: BrowserAccountActionGate,
): Promise<BrowserAccountActionHeldResult | undefined> {
  const spec = accountActionTargetSpec(command);
  if (!spec) return undefined;
  let facts: AccountActionFacts;
  try {
    facts = await classifyTarget(page, spec);
    if (facts.sensitive) {
      const documentId = await documentIdentity(page);
      if (documentId) facts = { ...facts, documentId };
    }
  } catch (error) {
    return browserAccountActionUncheckedResult(error);
  }
  return decideBrowserAccountAction(command, facts, context, gate);
}

/**
 * The account step check of one managed browser. It owns that browser's in-memory challenge store
 * (no persistence: closing the CLI drops every pending challenge) and binds each challenge to the
 * task's session, this browser and its generation, and the tab.
 */
export class ManagedBrowserAccountActions {
  readonly #gate = new BrowserAccountActionGate();

  constructor(private readonly browserId: string) {}

  check(
    page: Page,
    input: Pick<BrowserControlExecuteInput, "sessionId" | "command" | "accountActionApproval">,
    browserGeneration: number,
    tabId: string,
  ): Promise<BrowserAccountActionHeldResult | undefined> {
    return checkManagedBrowserAccountAction(
      page,
      input.command,
      {
        scope: { sessionId: input.sessionId, browserId: this.browserId, browserGeneration, tabId },
        ...(input.accountActionApproval ? { approval: input.accountActionApproval } : {}),
      },
      this.#gate,
    );
  }
}
