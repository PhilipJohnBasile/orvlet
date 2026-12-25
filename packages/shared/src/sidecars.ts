// Sidecars (specs/sidecars.md): user-added programs Main supervises. Runtime-validated definitions
// (the `sidecars.json` file), the commands Settings sends, and the state Main reports. Nothing here
// carries a credential; `env` values are stored like command arguments.
import { z } from "zod";

export const SIDECARS_FILE_VERSION = 1;
export const SIDECARS_MAX = 20;
export const SIDECAR_MAX_ARGS = 64;
export const SIDECAR_MAX_ENV = 32;
export const SIDECAR_MAX_LOG_LINES = 200;
export const SIDECAR_MAX_LOG_LINE_CHARS = 1_000;
export const SIDECAR_STOP_GRACE_MS = 3_000;
export const SIDECARS_FILE_NAME = "sidecars.json";

/** Variables Orvlet sets itself; a sidecar's `env` cannot replace them. */
export function isReservedSidecarEnvName(name: string): boolean {
  return (
    name.startsWith("ORVLET_") ||
    name.startsWith("ELECTRON_") ||
    name === "PATH" ||
    name === "HOME" ||
    name === "NODE_OPTIONS"
  );
}

const absolutePathSchema = z
  .string()
  .min(2)
  .max(1_024)
  .refine((value) => value.startsWith("/") && !value.includes("\0"), "Must be an absolute path.");

export const sidecarDefinitionSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    name: z.string().trim().min(1).max(80),
    command: absolutePathSchema,
    args: z.array(z.string().max(4_096).refine((value) => !value.includes("\0"))).max(SIDECAR_MAX_ARGS),
    cwd: absolutePathSchema.optional(),
    env: z
      .record(z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/), z.string().max(4_096).refine((value) => !value.includes("\0")))
      .refine((env) => Object.keys(env).length <= SIDECAR_MAX_ENV, `At most ${SIDECAR_MAX_ENV} variables.`)
      .refine(
        (env) => Object.keys(env).every((name) => !isReservedSidecarEnvName(name)),
        "ORVLET_*, ELECTRON_*, PATH, HOME and NODE_OPTIONS are set by Orvlet.",
      ),
    enabled: z.boolean(),
    kind: z.enum(["service", "scheduled"]),
    restart: z.enum(["on-failure", "always", "never"]),
    /** Five-field cron expression in local time; required for `scheduled`. */
    schedule: z.string().trim().min(9).max(200).optional(),
  })
  .strict()
  .refine((value) => value.kind !== "scheduled" || value.schedule !== undefined, {
    message: "A scheduled sidecar needs a schedule.",
    path: ["schedule"],
  })
  .refine((value) => value.schedule === undefined || value.schedule.split(/\s+/).length === 5, {
    message: "The schedule must have five fields: minute hour day month weekday.",
    path: ["schedule"],
  });
export type SidecarDefinition = z.infer<typeof sidecarDefinitionSchema>;

export const sidecarsFileSchema = z
  .object({
    version: z.literal(SIDECARS_FILE_VERSION),
    sidecars: z.array(sidecarDefinitionSchema).max(SIDECARS_MAX),
  })
  .strict()
  .refine((file) => new Set(file.sidecars.map((sidecar) => sidecar.id)).size === file.sidecars.length, "Duplicate sidecar ids.");
export type SidecarsFile = z.infer<typeof sidecarsFileSchema>;

export const sidecarStatusSchema = z.enum(["stopped", "running", "waiting", "blocked", "scheduled", "disabled"]);
export type SidecarStatus = z.infer<typeof sidecarStatusSchema>;

export const sidecarExitSchema = z
  .object({
    code: z.number().int().nullable(),
    signal: z.string().max(32).nullable(),
    at: z.number().int().nonnegative(),
  })
  .strict();
export type SidecarExit = z.infer<typeof sidecarExitSchema>;

export const sidecarRuntimeSchema = z
  .object({
    definition: sidecarDefinitionSchema,
    status: sidecarStatusSchema,
    pid: z.number().int().positive().optional(),
    startedAt: z.number().int().nonnegative().optional(),
    lastExit: sidecarExitSchema.optional(),
    restarts: z.number().int().nonnegative(),
    nextRunAt: z.number().int().nonnegative().optional(),
    logs: z.array(z.string().max(SIDECAR_MAX_LOG_LINE_CHARS + 16)).max(SIDECAR_MAX_LOG_LINES),
  })
  .strict();
export type SidecarRuntime = z.infer<typeof sidecarRuntimeSchema>;

export const sidecarsStateSchema = z
  .object({
    sidecars: z.array(sidecarRuntimeSchema).max(SIDECARS_MAX),
    /** The file could not be read; nothing was started and nothing will be written. */
    error: z.string().max(1_000).optional(),
  })
  .strict();
export type SidecarsState = z.infer<typeof sidecarsStateSchema>;

export const sidecarsCommandSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("save"), sidecar: sidecarDefinitionSchema }).strict(),
  z.object({ type: z.literal("remove"), id: z.string().min(1).max(64) }).strict(),
  z.object({ type: z.literal("start"), id: z.string().min(1).max(64) }).strict(),
  z.object({ type: z.literal("stop"), id: z.string().min(1).max(64) }).strict(),
  z.object({ type: z.literal("restart"), id: z.string().min(1).max(64) }).strict(),
  z.object({ type: z.literal("runNow"), id: z.string().min(1).max(64) }).strict(),
]);
export type SidecarsCommand = z.infer<typeof sidecarsCommandSchema>;

export const sidecarsCommandResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), state: sidecarsStateSchema }).strict(),
  z.object({ ok: z.literal(false), message: z.string().max(1_000), state: sidecarsStateSchema }).strict(),
]);
export type SidecarsCommandResult = z.infer<typeof sidecarsCommandResultSchema>;

/** Cuts a sidecar output line for the in-memory log. */
export function boundSidecarLogLine(line: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = line.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
  return clean.length > SIDECAR_MAX_LOG_LINE_CHARS ? `${clean.slice(0, SIDECAR_MAX_LOG_LINE_CHARS)} […]` : clean;
}
