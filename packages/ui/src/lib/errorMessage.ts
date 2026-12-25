import { stripSshHostKeyErrorMarker } from "@orvlet/shared";

export function getErrorMessage(error: unknown): string {
  const rawMessage =
    error instanceof Error ? error.message : typeof error === "string" ? error : String(error);

  // There are errors in the remote connection link "Error: ..." the pre-sign,
  // The upper floor is packed again Error or directly String(error) When displayed, it will be overlaped "Error: Error: ...".
  // Here we unify the repeated prefix, retaining only truly meaningful errors.
  // A host key refusal carries a machine-readable marker line; show only the readable text.
  return stripSshHostKeyErrorMarker(rawMessage.replace(/^(Error:\s*)+/i, "").trim());
}
