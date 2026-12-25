import {
  ComputerUseActionObservationSchema,
  type ComputerUseActionObservation,
} from "@orvlet/contracts";

// Action verification (specs/computer-use.md, "Action verification"): about 120 ms after a
// foreground click, typing, key press, scroll, drag or hover the helper reads which app is in
// front, the target window's title and window count, and the focused element's role and label
// (never its value). This module states it in one sentence, so the model notices at once when the
// target lost the front, a dialog or new window opened, or focus is not where it expected.

const DISPLAY_MAX_CHARS = 80;

function display(text: string | null | undefined): string | undefined {
  if (!text) return undefined;
  // Text from another process: strip control characters and bound it.
  const clean = [...text].filter((character) => {
    const code = character.codePointAt(0)!;
    return code > 0x1f && !(code >= 0x7f && code <= 0x9f);
  }).join("").trim();
  if (!clean) return undefined;
  return clean.length > DISPLAY_MAX_CHARS ? `${clean.slice(0, DISPLAY_MAX_CHARS)}…` : clean;
}

/** The validated observation in a helper result, or undefined when absent or malformed. */
export function readActionObservation(result: unknown): ComputerUseActionObservation | undefined {
  if (!result || typeof result !== "object") return undefined;
  const parsed = ComputerUseActionObservationSchema.safeParse((result as { after?: unknown }).after);
  return parsed.success ? parsed.data : undefined;
}

export function formatActionObservation(app: string, observation: ComputerUseActionObservation): string {
  const parts: string[] = [];
  const frontmost = display(observation.frontmostApp);
  parts.push(
    observation.targetFrontmost
      ? `${app} is frontmost`
      : `${app} is not frontmost${frontmost ? ` (${frontmost} is)` : ""}; later input may not reach it`,
  );
  const title = display(observation.windowTitle);
  if (title) parts.push(`window ${JSON.stringify(title)}`);
  if (typeof observation.windowCount === "number" && observation.windowCount > 1) {
    parts.push(`${observation.windowCount} windows open`);
  }
  if (observation.focused) {
    const role = observation.focused.role.startsWith("AX") ? observation.focused.role.slice(2) : observation.focused.role;
    const label = display(observation.focused.label);
    parts.push(`focus on ${role}${label ? ` ${JSON.stringify(label)}` : ""}`);
  }
  return `After it: ${parts.join("; ")}.`;
}

/** Appends the verification sentence to a tool's summary when the helper sent one. */
export function withActionReport(summary: string, app: string, result: unknown): string {
  const observation = readActionObservation(result);
  return observation ? `${summary} ${formatActionObservation(app, observation)}` : summary;
}
