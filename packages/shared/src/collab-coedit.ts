// Co-editing a shared file (specs/collab-coediting.md): the runtime-validated messages between the
// sharing window, Main and the guest. The payloads are y-protocols messages in base64; Main relays them
// without decoding. No Yjs here (the peer is `collab-coedit-peer.ts`).
import { z } from "zod";

export * from "./collab-coedit-limits.js";
import { COLLAB_COEDIT_MAX_MESSAGE_BYTES, COLLAB_COEDIT_MAX_MESSAGES_PER_POST } from "./collab-coedit-limits.js";

/** Base64 of at most 256 KiB of bytes. */
const messageSchema = z
  .string()
  .min(1)
  .max(Math.ceil(COLLAB_COEDIT_MAX_MESSAGE_BYTES / 3) * 4)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/u, "Expected base64.");

const idSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/u, "Invalid id.");

/** The file's base name as the guest sees it; never a path. */
const nameSchema = z
  .string()
  .min(1)
  .max(255)
  .refine((value) => !value.includes("/") && !value.includes("\0"), "Expected a file name, not a path.");

/** Sharing window → Main: a file is now open for co-editing. */
export const collabDocOpenSchema = z.object({ sessionId: z.string().min(1).max(512), docId: idSchema, name: nameSchema }).strict();
export type CollabDocOpen = z.infer<typeof collabDocOpenSchema>;

/** Sharing window → Main: co-editing ended. */
export const collabDocCloseSchema = z
  .object({ sessionId: z.string().min(1).max(512), docId: idSchema, reason: z.string().max(200).optional() })
  .strict();
export type CollabDocClose = z.infer<typeof collabDocCloseSchema>;

/**
 * Sharing window → Main → guests, and guest → Main → sharing window: y-protocols messages.
 * `guestId` is set only by Main, from the authenticated token, on messages it hands to the sharing
 * window. `exceptGuestId` is set by the sharing window on a relayed guest message so Main does not
 * send it back to the guest it came from (specs/collab-coediting-multi-guest-row1247.md).
 */
export const collabDocMessagesSchema = z
  .object({
    sessionId: z.string().min(1).max(512),
    docId: idSchema,
    messages: z.array(messageSchema).max(COLLAB_COEDIT_MAX_MESSAGES_PER_POST),
    guestId: idSchema.optional(),
    exceptGuestId: idSchema.optional(),
    /** Sharing window → Main: the host refused this guest's update; force that guest to resync. */
    resyncGuestId: idSchema.optional(),
  })
  .strict()
  .refine((value) => value.messages.length > 0 || value.resyncGuestId !== undefined, "Expected messages.");
export type CollabDocMessages = z.infer<typeof collabDocMessagesSchema>;

/** Guest `POST /api/v1/doc` body. */
export const collabDocPostBodySchema = z
  .object({ docId: idSchema, messages: z.array(messageSchema).min(1).max(COLLAB_COEDIT_MAX_MESSAGES_PER_POST) })
  .strict();

