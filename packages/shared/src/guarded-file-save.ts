import { z } from "zod";
import type { SaveFileResult } from "./platform.js";
export const guardedSaveSchema = z.discriminatedUnion("phase", [
  z
    .object({
      phase: z.literal("prepare-guarded"),
      suggestedName: z
        .string()
        .min(1)
        .max(120)
        .regex(/^[^/\\]+$/)
        .refine((name) => !name.includes(String.fromCharCode(0))),
      bytesLength: z
        .number()
        .int()
        .min(1)
        .max(2 * 1024 * 1024),
    })
    .strict(),
  z
    .object({
      phase: z.literal("commit-guarded"),
      ticket: z.string().uuid(),
      data: z
        .instanceof(ArrayBuffer)
        .refine((data) => data.byteLength > 0 && data.byteLength <= 2 * 1024 * 1024),
    })
    .strict(),
  z.object({ phase: z.literal("abort-guarded"), ticket: z.string().uuid() }).strict(),
]);
export type GuardedSaveRequest = z.infer<typeof guardedSaveSchema>;
export type GuardedSaveReply = SaveFileResult & { ticket?: string };
export async function saveFileGuarded(
  invoke: (request: GuardedSaveRequest) => Promise<GuardedSaveReply>,
  request: { data: ArrayBuffer; suggestedName: string },
  isCurrent: () => boolean | Promise<boolean>,
): Promise<SaveFileResult> {
  // Copy before opening the dialog: subsequent caller mutation cannot change admitted bytes.
  const data = request.data.slice(0);
  const start = guardedSaveSchema.parse({
    phase: "prepare-guarded",
    suggestedName: request.suggestedName,
    bytesLength: data.byteLength,
  });
  if (!(await isCurrent())) return { success: false, error: "stale_scene" };
  const prepared = await invoke(start);
  if (!prepared.ticket) return prepared;
  try {
    if (!(await isCurrent())) return { success: false, error: "stale_scene" };
    return await invoke({ phase: "commit-guarded", ticket: prepared.ticket, data });
  } finally {
    await invoke({ phase: "abort-guarded", ticket: prepared.ticket }).catch(() => undefined);
  }
}
