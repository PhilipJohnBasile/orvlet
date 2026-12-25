/**
 * Account steps stay with the user (specs/browser-account-actions-v153-row-1374.md): what every
 * browser backend decides once a command's target is classified, and the one-use challenge store.
 * The backend that executes page commands owns one store (Main for the in-app browser and "Your
 * Chrome", the CLI process for its headless browser). It owns no task or approval state; a restart
 * drops every pending challenge (fail closed). Node only (node:crypto).
 */
import { createHash, randomBytes } from "node:crypto";
import {
  BROWSER_ACCOUNT_ACTION_NOT_HERE_MESSAGE,
  BROWSER_ACCOUNT_ACTION_REQUIRED_CODE,
  BROWSER_ACCOUNT_ACTION_STALE_CODE,
  BROWSER_ACCOUNT_ACTION_STALE_MESSAGE,
  browserAccountActionKindSchema,
  describeBrowserAccountAction,
  type BrowserAccountActionChallenge,
} from "./account-action.js";
import type { AccountActionFacts } from "./account-action-classifier.js";
import type { BrowserCommand } from "./commands.js";

const CHALLENGE_TTL_MS = 10 * 60_000;
const MAX_PENDING_CHALLENGES = 64;

/** The owner a held command belongs to; an approval only runs for the same owner and tab. */
export interface BrowserAccountActionScope {
  sessionId: string;
  browserId: string;
  browserGeneration: number;
  tabId: string;
}

export interface BrowserAccountActionContext {
  scope: BrowserAccountActionScope;
  approval?: { challengeId: string };
  /**
   * The command as the agent sent it. The digest is taken of this one, not of an executor rewrite
   * (the pointer path shortens `timeoutMs` to what is left), so a resubmission matches.
   */
  command?: BrowserCommand;
  /** Defaults to the backend's own store. */
  gate?: BrowserAccountActionGate;
}

/** A step that did not run: held with a challenge, held where nobody can approve, stale, or not checkable. */
export interface BrowserAccountActionHeldResult {
  ok: false;
  error: {
    code: "execution_error" | typeof BROWSER_ACCOUNT_ACTION_REQUIRED_CODE | typeof BROWSER_ACCOUNT_ACTION_STALE_CODE;
    message: string;
    sideEffect: "none";
  };
  accountAction?: BrowserAccountActionChallenge;
}

interface PendingChallenge {
  scopeKey: string;
  digest: string;
  fingerprint: string;
  url: string;
  documentId: string;
  expiresAt: number;
}

function scopeKeyOf(scope: BrowserAccountActionScope): string {
  return JSON.stringify([scope.sessionId, scope.browserId, scope.browserGeneration, scope.tabId]);
}

/** Stable JSON (sorted keys) so the resubmitted command has the same digest. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export function browserCommandDigest(command: BrowserCommand): string {
  return createHash("sha256").update(stableJson(command)).digest("hex");
}

export class BrowserAccountActionGate {
  private readonly pending = new Map<string, PendingChallenge>();

  constructor(private readonly options: { now?: () => number; ttlMs?: number; max?: number } = {}) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private prune(): void {
    const now = this.now();
    for (const [id, entry] of this.pending) if (entry.expiresAt <= now) this.pending.delete(id);
  }

  get size(): number {
    this.prune();
    return this.pending.size;
  }

  issue(scope: BrowserAccountActionScope, command: BrowserCommand, facts: AccountActionFacts): BrowserAccountActionChallenge {
    this.prune();
    while (this.pending.size >= (this.options.max ?? MAX_PENDING_CHALLENGES)) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
    const challengeId = randomBytes(18).toString("base64url");
    this.pending.set(challengeId, {
      scopeKey: scopeKeyOf(scope),
      digest: browserCommandDigest(command),
      fingerprint: facts.fingerprint ?? "",
      url: facts.url ?? "",
      documentId: facts.documentId ?? "",
      expiresAt: this.now() + (this.options.ttlMs ?? CHALLENGE_TTL_MS),
    });
    const kind = browserAccountActionKindSchema.safeParse(facts.kind);
    return {
      challengeId,
      kind: kind.success ? kind.data : "account-form-submit",
      origin: facts.origin ?? "this page",
      target: facts.target ?? "",
      step: facts.step ?? "act on",
    };
  }

  /**
   * One use: the challenge is removed whatever the outcome. True only when the owner, tab, page,
   * document, command and target still match and the challenge has not expired.
   */
  consume(
    approval: { challengeId: string },
    scope: BrowserAccountActionScope,
    command: BrowserCommand,
    facts: AccountActionFacts,
  ): boolean {
    const entry = this.pending.get(approval.challengeId);
    this.pending.delete(approval.challengeId);
    if (!entry || entry.expiresAt <= this.now()) return false;
    return (
      entry.scopeKey === scopeKeyOf(scope) &&
      entry.digest === browserCommandDigest(command) &&
      entry.fingerprint === (facts.fingerprint ?? "") &&
      entry.url === (facts.url ?? "") &&
      entry.documentId === (facts.documentId ?? "")
    );
  }
}

/** Fail closed: a step whose page could not be checked does not run. */
export function browserAccountActionUncheckedResult(error: unknown): BrowserAccountActionHeldResult {
  return {
    ok: false,
    error: {
      code: "execution_error",
      message: `The page was changing, so Orvlet could not check whether this is an account step. Try it again. (${error instanceof Error ? error.message : String(error)})`,
      sideEffect: "none",
    },
  };
}

/**
 * The decision once the target is classified. Undefined: run the command. A result: do not run it
 * (held with a challenge, held where nobody can approve, or stale after an approval). `gate` is the
 * backend's store, used when the context names none.
 */
export function decideBrowserAccountAction(
  command: BrowserCommand,
  facts: AccountActionFacts,
  context: BrowserAccountActionContext | undefined,
  backendGate: BrowserAccountActionGate,
): BrowserAccountActionHeldResult | undefined {
  const gate = context?.gate ?? backendGate;
  const sent = context?.command ?? command;
  if (!facts.sensitive) {
    // An approval for a step that is no longer an account step is spent.
    if (context?.approval) gate.consume(context.approval, context.scope, sent, facts);
    return undefined;
  }
  if (!context) {
    return {
      ok: false,
      error: { code: BROWSER_ACCOUNT_ACTION_REQUIRED_CODE, message: BROWSER_ACCOUNT_ACTION_NOT_HERE_MESSAGE, sideEffect: "none" },
    };
  }
  if (context.approval) {
    if (gate.consume(context.approval, context.scope, sent, facts)) return undefined;
    return {
      ok: false,
      error: { code: BROWSER_ACCOUNT_ACTION_STALE_CODE, message: BROWSER_ACCOUNT_ACTION_STALE_MESSAGE, sideEffect: "none" },
    };
  }
  const challenge = gate.issue(context.scope, sent, facts);
  return {
    ok: false,
    error: {
      code: BROWSER_ACCOUNT_ACTION_REQUIRED_CODE,
      message: `This account step needs the user's approval: ${describeBrowserAccountAction(challenge)}.`,
      sideEffect: "none",
    },
    accountAction: challenge,
  };
}
