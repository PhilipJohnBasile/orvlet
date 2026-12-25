// Account steps stay with the user (specs/browser-account-actions-v153-row-1374.md): the agent
// side of a held browser step. Main holds the command and returns a challenge; the task's running
// `js` call asks the user once; only an allow sends the same command again with the challenge id in
// the request envelope, which a JavaScript cell can never set.
import type { BrowserCommandResult } from "@orvlet/contracts";
import type { BrowserSiteActivity } from "@orvlet/core";
import {
  BROWSER_ACCOUNT_ACTION_NO_APPROVER_MESSAGE,
  BROWSER_ACCOUNT_ACTION_REQUIRED_CODE,
  BROWSER_ACCOUNT_ACTION_STALE_MESSAGE,
  browserAccountActionChallengeSchema,
  browserAccountActionDeniedMessage,
  type BrowserAccountActionChallenge,
  type BrowserCommand,
} from "@orvlet/shared";

/** A held account step in a backend result (validated; anything malformed is not a challenge). */
export function accountActionChallengeOf(result: unknown): BrowserAccountActionChallenge | undefined {
  if (!result || typeof result !== "object") return undefined;
  const record = result as { error?: { code?: unknown }; accountAction?: unknown };
  if (record.error?.code !== BROWSER_ACCOUNT_ACTION_REQUIRED_CODE) return undefined;
  const parsed = browserAccountActionChallengeSchema.safeParse(record.accountAction);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Account steps stay with the user (specs/browser-account-actions-v153-row-1374.md). When the
 * backend holds the command, the task's running `js` call asks the user once; only an allow sends
 * the same command again, with the challenge id in the envelope (never in the command, which the
 * cell builds). A deny, an ended call or a second hold fails the step without running it.
 */
export async function executeWithAccountActionApproval(
  input: { sessionId: string; command: BrowserCommand },
  activity: BrowserSiteActivity,
  signal: AbortSignal,
  execute: (
    command: BrowserCommand,
    accountActionApproval?: { challengeId: string },
  ) => Promise<BrowserCommandResult>,
): Promise<BrowserCommandResult> {
  const { command } = input;
  const first = await execute(command);
  const challenge = accountActionChallengeOf(first);
  if (!challenge) return first;
  // The calling session's running `js` call asks (a browser subagent's own call for its steps).
  const approver = activity.accountActionApprover(input.sessionId);
  if (!approver) throw new Error(BROWSER_ACCOUNT_ACTION_NO_APPROVER_MESSAGE);
  const allowed = await approver.ask(
    { kind: challenge.kind, origin: challenge.origin, target: challenge.target, step: challenge.step },
    signal,
  );
  if (!allowed) throw new Error(browserAccountActionDeniedMessage(challenge));
  const second = await execute(command, { challengeId: challenge.challengeId });
  if (accountActionChallengeOf(second)) throw new Error(BROWSER_ACCOUNT_ACTION_STALE_MESSAGE);
  return second;
}
