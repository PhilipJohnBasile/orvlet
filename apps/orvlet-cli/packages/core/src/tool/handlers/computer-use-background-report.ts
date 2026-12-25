import {
  ComputerUseBackgroundObservationSchema,
  type ComputerUseBackgroundObservation,
} from "@orvlet/contracts";

// Row 1389 (specs/computer-use.md, "Explicit background accessibility input"): a background
// accessibility action sends no activation, focus, pointer, keyboard or clipboard operation. The
// helper reads the state around the action and this module turns it into plain English for the
// model and the transcript, so a target that brought itself forward, a clipboard change, pointer
// movement or a target that quit is reported instead of silently assumed away.

const APP_NAME_MAX_CHARS = 80;

/** Reads the helper's validated observation from a command result, or undefined when absent. */
export function readBackgroundObservation(result: unknown): ComputerUseBackgroundObservation | undefined {
  if (!result || typeof result !== "object") return undefined;
  const parsed = ComputerUseBackgroundObservationSchema.safeParse((result as { background?: unknown }).background);
  return parsed.success ? parsed.data : undefined;
}

function displayName(name: string | null | undefined): string | undefined {
  if (!name) return undefined;
  // App names are display text from another process: strip control characters and bound them.
  const clean = [...name].filter((character) => {
    const code = character.codePointAt(0)!;
    return code > 0x1f && !(code >= 0x7f && code <= 0x9f);
  }).join("").trim();
  if (!clean) return undefined;
  return clean.length > APP_NAME_MAX_CHARS ? `${clean.slice(0, APP_NAME_MAX_CHARS)}…` : clean;
}

/** One or more sentences describing what stayed unchanged or changed around the action. */
export function formatBackgroundObservation(app: string, observation: ComputerUseBackgroundObservation): string {
  const before = displayName(observation.frontmostAppBefore);
  const after = displayName(observation.frontmostAppAfter);
  const sentences: string[] = [];
  if (observation.targetBecameFrontmost) {
    sentences.push(`${app} brought itself to the front in response; Orvlet did not activate it.`);
  } else if (observation.frontmostChanged) {
    sentences.push(
      `The frontmost app changed from ${before ?? "no app"} to ${after ?? "no app"} while the action ran; Orvlet did not change it.`,
    );
  } else {
    sentences.push(`Orvlet did not activate ${app}; ${before ?? "the frontmost app"} stayed in front.`);
  }
  sentences.push(
    observation.pointerMoved
      ? "The pointer moved while the action ran; Orvlet sent no pointer events."
      : "The pointer did not move.",
  );
  sentences.push(
    observation.clipboardChanged
      ? "The clipboard changed while the action ran; Orvlet did not use the clipboard."
      : "The clipboard was not changed.",
  );
  if (observation.targetTerminated) sentences.push(`${app} quit after the action.`);
  return sentences.join(" ");
}

/** Appends the background report to a tool's summary when the helper sent an observation. */
export function withBackgroundReport(summary: string, app: string, result: unknown): string {
  const observation = readBackgroundObservation(result);
  return observation ? `${summary} ${formatBackgroundObservation(app, observation)}` : summary;
}
