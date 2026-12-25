// The project's pre-commit security hook as the desktop sees it (specs/security-gate.md, "Pre-commit
// hook", desktop). The Host runs the bundled `orvlet security hook` command, the single owner of the
// hook file; these are the request and answer shapes. Pure.
import { z } from "zod";

export const securityHookRequestSchema = z
  .object({
    workspacePath: z.string().min(1).max(16_384),
    workspaceIdentity: z.string().max(4096).optional(),
  })
  .strict();
export type SecurityHookRequest = z.infer<typeof securityHookRequestSchema>;

export const securityHookInstallRequestSchema = securityHookRequestSchema
  .extend({
    /** Replace another tool's pre-commit hook (kept as `pre-commit.orvlet-backup`, restored on remove). */
    replaceForeign: z.boolean().optional(),
  })
  .strict();
export type SecurityHookInstallRequest = z.infer<typeof securityHookInstallRequestSchema>;

export type SecurityHookState = "not-installed" | "orvlet" | "foreign";

export interface SecurityHookStatus {
  readonly hookPath: string;
  readonly state: SecurityHookState;
  /** The script install writes, shown before installing. */
  readonly script: string;
}

export interface SecurityHookChange {
  readonly status: SecurityHookStatus;
  /** The command's own sentence, for example "Installed Orvlet's pre-commit hook at …". */
  readonly message: string;
}

/** Parses `orvlet security hook show` output: `<path> (<state>)`, a blank line, then the script. */
export function parseSecurityHookShow(output: string): SecurityHookStatus {
  const newline = output.indexOf("\n");
  const first = (newline < 0 ? output : output.slice(0, newline)).trim();
  const match = /^(.*) \((not installed|Orvlet's hook is installed|another pre-commit hook is installed)\)$/u.exec(first);
  if (!match?.[1]) throw new Error("The security hook command gave an unexpected answer.");
  const state: SecurityHookState =
    match[2] === "not installed" ? "not-installed" : match[2] === "Orvlet's hook is installed" ? "orvlet" : "foreign";
  const script = newline < 0 ? "" : output.slice(newline + 1).replace(/^\n/u, "");
  return { hookPath: match[1], state, script };
}
