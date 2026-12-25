// Named shell profiles for the in-app terminal (row 2486, specs/terminal-workbench.md "Shell profiles"):
// a shell program, its arguments and extra environment, picked per terminal tab. Pure: no file system access.
import { z } from "zod";

export const TERMINAL_SHELL_PROFILES_MAX = 12;
export const TERMINAL_SHELL_PROFILE_MAX_ARGS = 16;
export const TERMINAL_SHELL_PROFILE_MAX_ENV = 24;

/** Variables a profile may not set: they load code into the shell or change what it trusts. */
const FORBIDDEN_ENV = /^(?:LD_[A-Z_]+|DYLD_[A-Z_]+|NODE_OPTIONS|BASH_ENV|ENV|PROMPT_COMMAND|ORVLET_[A-Z0-9_]*)$/u;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u;

export const terminalShellProfileSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/u),
    name: z.string().trim().min(1).max(40),
    /** Absolute path of the shell program. */
    shell: z.string().min(1).max(500).refine((value) => value.startsWith("/") && !value.includes("\0"), "The shell must be an absolute path."),
    args: z.array(z.string().max(300).refine((value) => !value.includes("\0"))).max(TERMINAL_SHELL_PROFILE_MAX_ARGS).default([]),
    env: z.record(z.string(), z.string().max(2_000).refine((value) => !value.includes("\0"))).default({}),
    /** Row 2496: keep the Mac awake while a tab started from this profile runs. */
    preventSleep: z.boolean().optional(),
  })
  .strict()
  .superRefine((profile, ctx) => {
    const names = Object.keys(profile.env);
    if (names.length > TERMINAL_SHELL_PROFILE_MAX_ENV) ctx.addIssue({ code: "custom", message: "Too many environment variables." });
    for (const name of names) {
      if (!ENV_NAME.test(name)) ctx.addIssue({ code: "custom", message: `${name}: environment names use letters, digits and underscores.` });
      else if (FORBIDDEN_ENV.test(name)) ctx.addIssue({ code: "custom", message: `${name} cannot be set by a profile.` });
    }
  });
export type TerminalShellProfile = z.infer<typeof terminalShellProfileSchema>;

/** A stored list read entry by entry: bad entries and repeated ids are dropped, the rest kept (at most 12). */
export const terminalShellProfilesSettingSchema = z.preprocess((value) => {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const profiles: TerminalShellProfile[] = [];
  for (const entry of value) {
    const parsed = terminalShellProfileSchema.safeParse(entry);
    if (!parsed.success || seen.has(parsed.data.id)) continue;
    seen.add(parsed.data.id);
    profiles.push(parsed.data);
    if (profiles.length >= TERMINAL_SHELL_PROFILES_MAX) break;
  }
  return profiles;
}, z.array(terminalShellProfileSchema).optional());

/** The profile with this id, or undefined (an unknown id never falls back silently to another profile). */
export function findTerminalShellProfile(
  profiles: readonly TerminalShellProfile[] | undefined,
  id: string | undefined,
): TerminalShellProfile | undefined {
  return id ? profiles?.find((profile) => profile.id === id) : undefined;
}
