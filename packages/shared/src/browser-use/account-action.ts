/**
 * Browser account steps that stay with the user (specs/browser-account-actions-v153-row-1374.md).
 * Main holds a sensitive step before it acts and returns a challenge; the agent's browser broker asks
 * the user once and sends the same command again with the challenge id in the request envelope.
 * Pure: shared by Main, the Local Host, the agent runtime and the renderer.
 */
import { z } from "zod";

/** Error code of a held step (the result also carries `accountAction`). */
export const BROWSER_ACCOUNT_ACTION_REQUIRED_CODE = "account_action_requires_user";
/** Error code when an approved step no longer matches the page, the command or its owner. */
export const BROWSER_ACCOUNT_ACTION_STALE_CODE = "account_action_stale";

/** Tool name, rule id and options policy of the approval the agent runtime asks. */
export const BROWSER_ACCOUNT_ACTION_TOOL_NAME = "BrowserAccountAction";
export const BROWSER_ACCOUNT_ACTION_RULE_ID = "browser.accountAction";
export const BROWSER_ACCOUNT_ACTION_OPTIONS_POLICY = "account-action";

export const browserAccountActionKindSchema = z.enum([
  "password-field",
  "verification-code-field",
  "payment-card-field",
  "account-form-submit",
  "page-script-on-account-page",
]);
export type BrowserAccountActionKind = z.infer<typeof browserAccountActionKindSchema>;

const challengeIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/u);

/** The bounded description of a held step; never a typed value. */
export const browserAccountActionChallengeSchema = z
  .object({
    challengeId: challengeIdSchema,
    kind: browserAccountActionKindSchema,
    /** Origin of the page (scheme, host, port), or "this page" for an opaque one. */
    origin: z.string().min(1).max(300),
    /** The field or control, from untrusted page labels, cut to 60 characters. */
    target: z.string().max(200),
    /** What the step does, for example "type into", "press Enter in", "click", "run a page script on". */
    step: z.string().min(1).max(60),
  })
  .strict();
export type BrowserAccountActionChallenge = z.infer<typeof browserAccountActionChallengeSchema>;

/** Envelope field of a resubmitted command (never inside the command, which a cell builds). */
export const browserAccountActionApprovalSchema = z.object({ challengeId: challengeIdSchema }).strict();
export type BrowserAccountActionApproval = z.infer<typeof browserAccountActionApprovalSchema>;

const KIND_LABELS: Record<BrowserAccountActionKind, string> = {
  "password-field": "a password field",
  "verification-code-field": "a verification code field",
  "payment-card-field": "a payment card field",
  "account-form-submit": "a sign-in or account form",
  "page-script-on-account-page": "a page with a password or card field",
};

export function browserAccountActionKindLabel(kind: BrowserAccountActionKind): string {
  return KIND_LABELS[kind];
}

/** One English line for the approval and the refusal, for example "type into a password field ("New password") on https://example.test". */
export function describeBrowserAccountAction(
  challenge: Pick<BrowserAccountActionChallenge, "kind" | "origin" | "target" | "step">,
): string {
  const target = challenge.target.trim() ? ` ("${challenge.target.trim()}")` : "";
  return `${challenge.step} ${browserAccountActionKindLabel(challenge.kind)}${target} on ${challenge.origin}`;
}

/** The refusal the cell sees after the user denies (or the ask ends without an allow). */
export function browserAccountActionDeniedMessage(
  challenge: Pick<BrowserAccountActionChallenge, "kind" | "origin" | "target" | "step">,
): string {
  return `You kept this account step (${describeBrowserAccountAction(challenge)}) for yourself, so it was not done. Ask the user to do it.`;
}

export const BROWSER_ACCOUNT_ACTION_NO_APPROVER_MESSAGE =
  "This account step needs your approval, but the step that asked has ended, so it was not done.";
export const BROWSER_ACCOUNT_ACTION_STALE_MESSAGE =
  "The page changed after you approved this account step, so it was not done.";
export const BROWSER_ACCOUNT_ACTION_NOT_HERE_MESSAGE =
  "Recordings cannot act on password, verification code or card fields.";
