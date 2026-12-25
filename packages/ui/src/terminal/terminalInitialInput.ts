/**
 * One-time prompt prefill for a new terminal (specs/onboarding.md, "Welcome wizard", row 3197).
 * The welcome wizard types an install/sign-in command at the shell prompt; Orvlet never presses
 * Enter. A command containing a line break is refused rather than run by accident, and a write
 * that the Host rejects reports false so the caller only clears the stored prefill after the PTY
 * actually accepted the bytes.
 */
import { logger } from "@/logger.js";

type TerminalWrite = (request: { id: string; data: string }) => Promise<unknown> | unknown;

export function initialInputHasLineBreak(initialInput: string): boolean {
  return /[\r\n]/u.test(initialInput);
}

export async function writeTerminalInitialInput(
  write: TerminalWrite,
  id: string,
  initialInput: string | undefined,
): Promise<boolean> {
  if (!initialInput) return false;
  if (initialInputHasLineBreak(initialInput)) {
    logger.warn("[Terminal] refusing a prefilled command with a line break", {
      terminalId: id,
    });
    return false;
  }
  try {
    await write({ id, data: initialInput });
    return true;
  } catch (error) {
    logger.warn("[Terminal] prefilling the new terminal failed", { error: String(error) });
    return false;
  }
}
