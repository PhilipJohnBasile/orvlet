// Small state hooks for specs/tui-v537-cli-refresh.md, kept out of app.tsx.
import React from "react";
import type { Message } from "./app-model.js";
import { lastAgentResponseText } from "./app-last-response.js";
import type { ReasoningHeadingBuffer } from "./app-reasoning-heading.js";

/** The latest agent response text, read lazily when the external editor opens (row 1933). */
export function useLastAgentResponse(messages: readonly Message[]): () => string | undefined {
  const ref = React.useRef(messages);
  ref.current = messages;
  return React.useCallback(() => lastAgentResponseText(ref.current), []);
}

/** The live reasoning summary heading and the handle the session event handlers write it through (row 1870). */
export function useReasoningHeading(): {
  heading: string | undefined;
  handle: { buffer: ReasoningHeadingBuffer; set: (heading: string | undefined) => void };
} {
  const [heading, setHeading] = React.useState<string | undefined>();
  const handle = React.useMemo(() => ({ buffer: { value: "" }, set: setHeading }), []);
  return { heading, handle };
}
