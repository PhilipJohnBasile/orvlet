import { ComputerUseHelperError, type ComputerUseHelperClient } from "./computerUseHelperClient.js";

/**
 * The text recognition helper (specs/chronicle-screen-memory.md, "Text recognition helper"): its
 * own instance of the Computer Use helper binary that is sent nothing but `recognizeText`. A cold
 * Apple Vision recognizer can take more than a minute to load; because nothing else queues on this
 * process, a slow or timed-out recognition never delays or ends a screenshot, an Appshot, a preview
 * refresh or an agent action.
 */

/** Measured cold loads reached 68 s on a busy Mac (row 76 receipt); warm calls take under 0.4 s. */
export const TEXT_RECOGNITION_TIMEOUT_MS = 120_000;
/** Longer than Chronicle's longest interval (600 s), so the loaded recognizer is reused between ticks. */
export const TEXT_RECOGNITION_HELPER_IDLE_MS = 15 * 60_000;

export interface ComputerUseTextRecognizer {
  recognizeText(image: { data: string }): Promise<string>;
  /** Closes the helper (natural close when idle, termination when busy); later requests fail. */
  dispose(): Promise<void>;
}

export interface ComputerUseTextRecognizerOptions {
  helperPath: string | null;
  createHelper(executablePath: string): ComputerUseHelperClient;
  /** Test seams. */
  timeoutMs?: number;
  idleMs?: number;
}

export function createComputerUseTextRecognizer(options: ComputerUseTextRecognizerOptions): ComputerUseTextRecognizer {
  let helper: ComputerUseHelperClient | null = null;
  let inFlight = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const endIdle = (): void => {
    idleTimer = undefined;
    const ending = helper;
    helper = null;
    void ending?.terminate("helper_unavailable", "Text recognition ended after being idle.");
  };

  return {
    async recognizeText(image) {
      if (disposed) throw new ComputerUseHelperError("helper_unavailable", "Orvlet is quitting.");
      if (!options.helperPath) throw new ComputerUseHelperError("helper_unavailable", "The Computer Use helper is not installed.");
      clearTimeout(idleTimer);
      idleTimer = undefined;
      if (!helper) {
        helper = options.createHelper(options.helperPath);
        helper.setDiagnosticRole?.("ocr");
      }
      const client = helper;
      inFlight += 1;
      try {
        // A timeout ends this client's process only; the client starts a fresh one on the next request.
        const result = (await client.request(
          "recognizeText",
          { data: image.data },
          { timeoutMs: options.timeoutMs ?? TEXT_RECOGNITION_TIMEOUT_MS },
        )) as { text?: unknown } | null;
        return typeof result?.text === "string" ? result.text : "";
      } finally {
        inFlight -= 1;
        // The idle end never interrupts a recognition: it is armed only when none is in flight.
        if (inFlight === 0 && !disposed && helper) idleTimer = setTimeout(endIdle, options.idleMs ?? TEXT_RECOGNITION_HELPER_IDLE_MS);
      }
    },

    async dispose() {
      disposed = true;
      clearTimeout(idleTimer);
      idleTimer = undefined;
      const ending = helper;
      helper = null;
      if (ending && await ending.closeIdle() === "busy") {
        await ending.terminate("helper_unavailable", "Orvlet is quitting.");
      }
    },
  };
}
