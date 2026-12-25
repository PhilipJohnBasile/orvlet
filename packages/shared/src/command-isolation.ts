/**
 * VM isolation settings of the command sandbox (specs/isolated-vm-workspace-v153-row-736.md):
 * where the agent's Bash and terminal commands run, and the user's local VM resources.
 *
 * This module is pure: no file system or process access, so it is safe in every environment.
 */
import { z } from "zod";

const absolutePathSchema = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine((value) => value.startsWith("/"), { message: "must be an absolute path" });

/** Absent or `host` runs commands on this Mac; `vm` runs them in a local Linux VM, never falling back. */
export const commandIsolationSchema = z.enum(["host", "vm"]);
export type CommandIsolation = z.infer<typeof commandIsolationSchema>;

/**
 * The user's local VM resources: the signed runner, an aarch64 Linux kernel and the initramfs whose
 * init is the Orvlet guest agent. Nothing is downloaded or selected automatically.
 */
export const isolatedVmResourcesSchema = z
  .object({
    runnerPath: absolutePathSchema,
    kernelPath: absolutePathSchema,
    initialRamdiskPath: absolutePathSchema,
  })
  .strict();
export type IsolatedVmResources = z.infer<typeof isolatedVmResourcesSchema>;
