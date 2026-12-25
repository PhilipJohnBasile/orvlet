// The combined speed of the `PermissionRequest` hook chain and the Interaction broker.
//
// The old path awaits the hook chain after emitting emitPermissionRequested
// the chain, broker The answer deferred to wait hook Return to register. synchronize hook (Transfer of permission to the external UI and
// Block the waiting for external clicks on the bridge access) during the hanging, confirm the window has been visible to the user, but all clicks are made
// resolveInteraction “Unfortunate Success” is abandoned — confirming the permanent death of the window turn always hanging up.
// The two respondents start, the first decision enters into force, the loser immediately abort And not to be waiting.
import type { PermissionBrokerResult } from "@orvlet/contracts";
import { linkAbortSignal } from "./timeout.js";

interface PermissionResponderRaceInput {
  /**
   * hook The chain responds. resolve `undefined` There is no decision, there is no decision broker Unilaterally waiting
   * Getting the wrong as well as dealing with the departure and reversing {@link PermissionResponderRaceInput.onHookFailure} —
   * Support respondent infrastructure failure should not refuse the user’s decision.
   */
  runHooks: (signal: AbortSignal) => Promise<PermissionBrokerResult | undefined>;
  /**
   * broker reply to the Cannabis (v4 interaction deferred / TUI): the authorization must be in this function
   * synchronous call — this is the condition that the confirmation window is "visible and answerable"; the existing broker Contract guarantees it.
   * Rejected (timeout, cancelled, fail-closed) in hook: when not winning, the original is thrown up, with an error shape consistent with the old series route.
   */
  requestBroker: (
    signal: AbortSignal,
    claimResponse: () => boolean,
  ) => Promise<PermissionBrokerResult>;
  /** The external turn Cancel the signal: abort Both sides, then broker The refusal to go on the top. */
  signal?: AbortSignal;
  /** hook The chain throws wrong and the race has not yet received the message (invoice record) warn The Diary). */
  onHookFailure?: (error: unknown) => void;
}

interface PermissionResponderRaceOutcome {
  result: PermissionBrokerResult;
  source: "hook" | "broker";
}

export async function racePermissionResponders(
  input: PermissionResponderRaceInput,
): Promise<PermissionResponderRaceOutcome> {
  const hookController = new AbortController();
  const brokerController = new AbortController();
  const unlinkHook = linkAbortSignal(input.signal, hookController);
  const unlinkBroker = linkAbortSignal(input.signal, brokerController);

  let settled = false;
  let brokerClaimed = false;
  try {
    return await new Promise<PermissionResponderRaceOutcome>((resolve, reject) => {
      const settle = (action: () => void, abortLoser: AbortController) => {
        if (settled) return;
        settled = true;
        action();
        // First to meet the result again abort Loser: The End of the Loser (Sub-Process End, Reverse) RPC can never be cancelled
        // In turn, the winners are blocked — the defeat is the defeat itself.
        abortLoser.abort();
      };

      // broker Starting first: requestPermission register the response synchronously within deferred, Ensure that the window is visible
      // The user click will have a residence, not give hook Leave any exclusive window period.
      input
        .requestBroker(brokerController.signal, () => {
          if (settled || brokerController.signal.aborted) return false;
          brokerClaimed = true;
          hookController.abort();
          return true;
        })
        .then(
          (result) => settle(() => resolve({ result, source: "broker" }), hookController),
          (error) => {
            // hook We start after winning abort broker The rejection is its own cancellation, sweating;
            // Receipt of the Race in Non-Acceptance (excess time)/The external cancellation/fail-closed)It is a real mistake, throw it out.
            settle(() => reject(error), hookController);
          },
        );

      input.runHooks(hookController.signal).then(
        (decision) => {
          // No Decision = Return: not moving the speed of the race, broker Continue to wait unilaterally.
          if (decision === undefined || brokerClaimed) return;
          settle(() => resolve({ result: decision, source: "hook" }), brokerController);
        },
        (error) => {
          if (settled) return;
          input.onHookFailure?.(error);
        },
      );
    });
  } finally {
    unlinkHook();
    unlinkBroker();
  }
}
