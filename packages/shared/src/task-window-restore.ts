import { z } from "zod";
import {
  openTaskWindowRequestSchema,
  untrustedOpenTaskWindowRequestSchema,
} from "./desktopWindows.js";

export const MAX_RESTORED_TASK_WINDOWS = 64;
export const taskWindowDescriptorSchema = openTaskWindowRequestSchema
  .extend({
    kind: z.literal("local"),
    bounds: z
      .object({
        width: z.number().int().min(480).max(20_000),
        height: z.number().int().min(640).max(20_000),
        x: z.number().int().min(-100_000).max(100_000).optional(),
        y: z.number().int().min(-100_000).max(100_000).optional(),
        maximized: z.boolean(),
      })
      .strict(),
    /** Always on top (specs/desktop-windows.md, "Always on top"); absent means off. */
    alwaysOnTop: z.literal(true).optional(),
  })
  .strict();
export type TaskWindowDescriptor = z.infer<typeof taskWindowDescriptorSchema>;
export const taskWindowDescriptorsSchema = z
  .array(taskWindowDescriptorSchema)
  .max(MAX_RESTORED_TASK_WINDOWS);

/** Tolerant only on stored reads; patches retain strict validation. */
export function recoverTaskWindowDescriptors(value: unknown): TaskWindowDescriptor[] {
  if (!Array.isArray(value)) return [];
  const unique = new Map<string, TaskWindowDescriptor>();
  for (const raw of value.slice(0, MAX_RESTORED_TASK_WINDOWS * 4)) {
    const parsed = taskWindowDescriptorSchema.safeParse(raw);
    if (parsed.success) {
      const key = `${parsed.data.workspacePath}\0${parsed.data.taskId}`;
      if (unique.has(key) || unique.size < MAX_RESTORED_TASK_WINDOWS) unique.set(key, parsed.data);
    }
  }
  return [...unique.values()];
}

export const taskWindowLookupRequestSchema = z
  .object({
    type: z.literal("task-window-lookup"),
    requestId: z.string().uuid(),
    target: untrustedOpenTaskWindowRequestSchema.pick({
      taskId: true,
      workspacePath: true,
      workspaceIdentity: true,
      remoteSessionId: true,
    }),
  })
  .strict();
export type TaskWindowLookupRequest = z.infer<typeof taskWindowLookupRequestSchema>;
export const taskWindowLookupResultSchema = z
  .object({
    type: z.literal("task-window-lookup-result"),
    requestId: z.string().uuid(),
    status: z.enum(["available", "missing", "unavailable"]),
    title: z.string().max(200).optional(),
  })
  .strict();
export type TaskWindowLookupResult = z.infer<typeof taskWindowLookupResultSchema>;
export const taskWindowWorkspaceReadySchema = z
  .object({
    type: z.literal("task-window-workspace-ready"),
    workspacePath: openTaskWindowRequestSchema.shape.workspacePath,
  })
  .strict();
