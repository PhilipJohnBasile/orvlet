// Limits and the guest poll shape of co-editing (specs/collab-coediting.md), without zod, so the
// guest's page script can use them without bundling the schemas.
export const COLLAB_COEDIT_MAX_MESSAGE_BYTES = 256 * 1024;
export const COLLAB_COEDIT_MAX_MESSAGES_PER_POST = 32;
export const COLLAB_COEDIT_MAX_BODY_BYTES = 1024 * 1024;
export const COLLAB_COEDIT_MAX_TEXT_CHARS = 1_000_000;
export const COLLAB_COEDIT_MAX_DRAFT_BYTES = 256 * 1024;
export const COLLAB_COEDIT_OUTBOX_MAX_MESSAGES = 2_000;
export const COLLAB_COEDIT_OUTBOX_MAX_BYTES = 8 * 1024 * 1024;
export const COLLAB_COEDIT_MAX_MESSAGES_PER_POLL = 64;
export const COLLAB_COEDIT_POSTS_PER_SECOND = 20;
/** The whole encoded document (Yjs state) may not grow beyond this. */
export const COLLAB_COEDIT_MAX_STATE_BYTES = 4 * 1024 * 1024;
/** The host answers a sync step 1 at most this often. */
export const COLLAB_COEDIT_SYNC_ANSWER_INTERVAL_MS = 3_000;
/** Bytes the host may send per minute in answer to the guest's sync step 1. */
export const COLLAB_COEDIT_SYNC_ANSWER_BUDGET_BYTES = 16 * 1024 * 1024;
export const COLLAB_COEDIT_RELAY_FAILED = "A co-editing message could not be delivered, so co-editing stopped.";
export const COLLAB_COEDIT_FILE_REFUSED = "This file can no longer be co-edited.";
export const COLLAB_COEDIT_START_RACE = "The file changed while co-editing was starting. Try again.";
export const COLLAB_COEDIT_TOO_LARGE = "The shared file grew too large.";
export const COLLAB_COEDIT_STOPPED = "The host stopped co-editing.";

/** Guest `GET /api/v1/doc` answer. */
export interface CollabDocPoll {
  doc: { docId: string; name: string } | null;
  seq: number;
  messages: string[];
  resync: boolean;
  ended: string | null;
}
