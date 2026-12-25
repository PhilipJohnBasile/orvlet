import type {
  V4InteractionAnswer,
  V4InteractionRegistrationOptions,
} from "../orvlet-protocol-v4/interaction-registry.js";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";

/**
 * Let the legacy reverse RPC (`interaction/requestPermission`, etc.) and the v4 `resolveInteraction` command
 * race: whoever sends an answer first takes effect.
 *
 * The implementation is: "await the RPC first; the v4 result cancels the RPC":
 * - in v4Interactions, register interactionId (= the business requestId, same source as the v4 projected
 *   PendingInteraction.interactionId); when a v4 reply arrives, answer and abort within the
 *   controller so that requestClient rejects using ProtocolRequestError(-32021).
 * - in catch, if a v4 answer exists, filter the returned result (swallow the cancellation error); otherwise rethrow the original
 *   (including cancellation triggered by the caller's outerSignal), keeping the old path's error meaning unchanged.
 * - finally, uniformly cancel the registration + remove the outerSignal listener, so a late v4 response is ignored
 *   (the resolveInteraction handler and the reward are not involved).
 */
export async function raceClientRequestWithV4Interaction<T>(
  context: OrvletProtocolAgentServerContext,
  interactionId: string,
  outerSignal: AbortSignal | undefined,
  startRequest: (signal: AbortSignal) => Promise<T>,
  mapAnswer: (answer: V4InteractionAnswer) => T,
  registrationOptions?: V4InteractionRegistrationOptions,
): Promise<T> {
  const controller = new AbortController();
  // Every attempt independently awaits the failure notification; on success, the registry remains waiting for the V4 answer to be cancelled.
  // Only the rough judgment awaits the legacy reply; repeating the one-time notification would let re-examination be released early.
  let fullAccessFailure: Promise<void> | undefined;
  let finishAnswer!: () => void;
  const answerReady = new Promise<void>((resolve) => {
    finishAnswer = resolve;
  });
  const forwardAbort = () => {
    controller.abort();
    finishAnswer();
  };
  if (outerSignal?.aborted) {
    controller.abort();
  } else {
    outerSignal?.addEventListener("abort", forwardAbort, { once: true });
  }

  // Distinguish "the answer field is undefined" from "not yet answered" using a container rather than a bare value.
  let v4Answer: { answer: V4InteractionAnswer } | undefined;
  const unregister = context.v4Interactions.register(
    interactionId,
    (answer) => {
      v4Answer = { answer };
      controller.abort();
      finishAnswer();
    },
    registrationOptions?.fullAccess
      ? {
          ...registrationOptions,
          fullAccess: async () => {
            let notifyFailure!: () => void;
            const failure = new Promise<void>((resolve) => {
              notifyFailure = resolve;
            });
            fullAccessFailure = failure;
            try {
              await registrationOptions.fullAccess!();
            } catch (error) {
              if (fullAccessFailure === failure) fullAccessFailure = undefined;
              notifyFailure();
              throw error;
            }
          },
        }
      : registrationOptions,
  );

  const waitForFullAccess = async () => {
    while (fullAccessFailure && !v4Answer && !outerSignal?.aborted) {
      await Promise.race([fullAccessFailure, answerReady]);
    }
  };

  try {
    const result = await startRequest(controller.signal);
    if (fullAccessFailure) {
      await waitForFullAccess();
      if (v4Answer) return mapAnswer(v4Answer.answer);
      outerSignal?.throwIfAborted();
    }
    return result;
  } catch (error) {
    if (fullAccessFailure) await waitForFullAccess();
    if (v4Answer) {
      return mapAnswer(v4Answer.answer);
    }
    throw error;
  } finally {
    unregister();
    outerSignal?.removeEventListener("abort", forwardAbort);
  }
}
