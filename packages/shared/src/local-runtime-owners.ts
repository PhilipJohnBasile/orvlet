// Host ↔ Main messages for one agent runtime per local project across main windows
// (specs/desktop-windows.md, "The same local project in two windows"). Main keeps only key → owner Host.
import { z } from "zod";

// Preserve path bytes (including trailing spaces). Identities have already been trimmed by the Host.
const key = z.string().min(1).max(4096).refine((value) =>
  Boolean(value.trim()) && !value.includes("\0") && !value.trim().startsWith("remote:"),
);
const id = z.string().trim().min(1).max(200);

/** host → main: which Host runs the agent for this local workspace key? */
export const localRuntimeOwnerRequestSchema = z
  .object({ type: z.literal("local-runtime-owner-request"), requestId: id, workspaceKey: key })
  .strict();

/** main → host: the answer; a `peer` answer carries a MessagePort to the owner's agent channel. */
export const localRuntimeOwnerResultSchema = z
  .object({
    type: z.literal("local-runtime-owner-result"),
    requestId: id,
    workspaceKey: key,
    role: z.enum(["owner", "peer", "unavailable"]),
  })
  .strict();

/** main → owner host: serve this port's agent channel for another window's Host (port attached). */
export const localRuntimePeerAttachSchema = z
  .object({ type: z.literal("local-runtime-peer-attach"), attachmentId: id, workspaceKey: key })
  .strict();

/** main → peer host: the owner of this key went away. */
export const localRuntimeOwnerLostSchema = z
  .object({ type: z.literal("local-runtime-owner-lost"), workspaceKey: key })
  .strict();

export type LocalRuntimeOwnerRequest = z.infer<typeof localRuntimeOwnerRequestSchema>;
export type LocalRuntimeOwnerResult = z.infer<typeof localRuntimeOwnerResultSchema>;
export type LocalRuntimePeerAttach = z.infer<typeof localRuntimePeerAttachSchema>;
export type LocalRuntimeOwnerLost = z.infer<typeof localRuntimeOwnerLostSchema>;
