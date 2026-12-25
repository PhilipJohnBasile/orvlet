import { parseRuntimeInputPresentation } from "@orvlet/contracts";
import type { RuntimeMessageMetadata } from "./message-history.js";

/** The new mark decides to enter the real identity, not to allow coordinator inherited guide of real_user. */
export function runtimeInputMetadata(value: unknown): RuntimeMessageMetadata | undefined {
  const inputPresentation = parseRuntimeInputPresentation(value);
  if (!inputPresentation) return undefined;
  return {
    source:
      inputPresentation === "user_steer"
        ? "real_user"
        : inputPresentation === "external_content" || inputPresentation === "external_content_steer"
          ? "external_content"
          : "legacy_synthetic",
    inputPresentation,
  };
}
