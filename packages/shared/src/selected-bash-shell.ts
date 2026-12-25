// The user-selected Bash-tool shell (specs/command-sandbox.md, "Selected shell"). Pure; no I/O.

import { z } from "zod";

/** Shell families the Bash tool can drive (specs/command-sandbox.md, "Selected shell"). */
export const SELECTABLE_BASH_SHELL_NAMES = ["bash", "zsh"] as const;

/**
 * The user's selected Bash-tool shell: an absolute path to `bash` or `zsh`. Only this user-level
 * file can set it; project files cannot.
 */
export const selectedBashShellSchema = z
  .object({
    path: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .refine((value) => value.startsWith("/"), { message: "the shell path must be absolute" })
      .refine(
        (value) => (SELECTABLE_BASH_SHELL_NAMES as readonly string[]).includes(value.split("/").pop() ?? ""),
        { message: "the shell must be bash or zsh" },
      ),
  })
  .strict();
export type SelectedBashShell = z.infer<typeof selectedBashShellSchema>;
