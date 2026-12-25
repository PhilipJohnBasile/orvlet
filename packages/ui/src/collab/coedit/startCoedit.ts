// Starting co-editing (specs/collab-coediting.md, "Start"): the checks, then the text, then Main,
// then the checks and the text once more. Pure orchestration over injected steps, so the race with a
// reload during start is testable without a window.
import {
  COLLAB_COEDIT_FILE_REFUSED,
  COLLAB_COEDIT_MAX_DRAFT_BYTES,
  COLLAB_COEDIT_START_RACE,
  isSecretFilePath,
} from "@orvlet/shared";
import {
  HostCoeditSession,
  type HostCoeditBridge,
  type HostCoeditOptions,
} from "./hostCoeditSession.js";

export interface StartCoeditInput {
  path: string;
  name: string;
  sessionId: string;
  docId: string;
  bridge: HostCoeditBridge;
  /** The Host's real-path check of the file (`checkEditFlowPaths`); a reason when refused. */
  check(): Promise<string | null>;
  /** The editor's text and the file's version on disk, now. */
  snapshot(): { text: string; version: string };
  /** The display name of an authenticated guest id (the guests' awareness labels). */
  guestName(guestId?: string): string;
  onEnded(session: HostCoeditSession, reason: string): void;
  /** The session exists (guest messages may already arrive for it). */
  onCreated?(session: HostCoeditSession): void;
  options?: HostCoeditOptions;
  signal?: AbortSignal;
  isCurrent?(): boolean;
}

export async function startCoedit(
  input: StartCoeditInput,
): Promise<{ session: HostCoeditSession } | { message: string }> {
  const cancelled = () => input.signal?.aborted || input.isCurrent?.() === false;
  const stopped = { message: "Co-editing start was cancelled." };
  if (cancelled()) return stopped;
  if (isSecretFilePath(input.path))
    return { message: "Files that may contain secrets cannot be co-edited." };
  const refused = await input.check();
  if (cancelled()) return stopped;
  if (refused) return { message: `This file cannot be co-edited: ${refused}` };
  // The text is taken only after the check, then compared again after every await below.
  const before = input.snapshot();
  if (new TextEncoder().encode(before.text).length > COLLAB_COEDIT_MAX_DRAFT_BYTES) {
    return { message: "This file is too large to co-edit (more than 256 KiB)." };
  }
  let session!: HostCoeditSession;
  session = new HostCoeditSession(
    input.bridge,
    input.sessionId,
    input.docId,
    input.name,
    before.text,
    input.guestName,
    (reason) => input.onEnded(session, reason),
    input.options,
  );
  const abort = () => session.stop(stopped.message);
  input.signal?.addEventListener("abort", abort, { once: true });
  try {
    input.onCreated?.(session);
    if (cancelled()) {
      abort();
      return stopped;
    }
    if (!(await session.start()))
      return { message: "Co-editing could not start: the sharing session ended." };
    if (cancelled() || !session.active) {
      abort();
      return stopped;
    }
    const again = await input.check();
    if (cancelled() || !session.active) {
      abort();
      return stopped;
    }
    if (again) {
      session.stop(COLLAB_COEDIT_FILE_REFUSED);
      return { message: `${COLLAB_COEDIT_FILE_REFUSED} ${again}` };
    }
    const after = input.snapshot();
    if (
      after.text !== before.text ||
      after.version !== before.version ||
      session.peer.text.toString() !== after.text
    ) {
      session.stop(COLLAB_COEDIT_START_RACE);
      return { message: COLLAB_COEDIT_START_RACE };
    }
    return { session };
  } catch (error) {
    session.stop("Co-editing could not start.");
    throw error;
  } finally {
    input.signal?.removeEventListener("abort", abort);
  }
}
