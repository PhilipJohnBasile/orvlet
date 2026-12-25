// User-level files of the headless server, environments and runners (specs/headless-server.md).
// Every file is validated at runtime; an invalid file is an error naming the file, never a silent
// default that could widen what a run may do.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export function orvletCliDir(env: NodeJS.ProcessEnv): string {
  return join(env.HOME?.trim() || homedir(), ".orvlet", "cli");
}

export function serveStateDir(env: NodeJS.ProcessEnv): string {
  return join(orvletCliDir(env), "serve");
}

const name = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u, "letters, digits, '.', '_' or '-'");
const absolutePath = z.string().min(1).max(4096).refine((value) => value.startsWith("/"), "must be an absolute path");
const envName = z
  .string()
  .regex(/^[A-Z_][A-Z0-9_]*$/u)
  .refine(
    (value) =>
      !["PATH", "HOME", "SHELL", "USER"].includes(value) &&
      !value.startsWith("ORVLET_") &&
      !value.startsWith("SSH_"),
    "is reserved",
  );
const envMap = z.record(envName, z.string().max(8192)).refine((value) => Object.keys(value).length <= 64, "at most 64 variables");

export const agentProfileId = z
  .string()
  .regex(/^(default|reviewer|planner|orchestrator|dot|dot-research|custom:[A-Za-z0-9._-]{1,64})$/u);

/** The machine owner's dot (specs/headless-server.md, "The dot on an always-on host"). */
export const DOT_AGENT_IDS: readonly string[] = ["dot", "dot-research"];
export const runModeSchema = z.enum(["build", "edit", "plan"]);

export const cronScheduleSchema = z.union([
  z.strictObject({ cron: z.string().min(9).max(120) }),
  z.strictObject({ everyMinutes: z.number().int().min(1).max(10_080) }),
]);

const sidecarSchema = z.strictObject({
  name,
  command: absolutePath,
  args: z.array(z.string().max(8192)).max(64).default([]),
  cwd: absolutePath.optional(),
  env: envMap.optional(),
  restart: z.enum(["on-failure", "always", "never"]).default("on-failure"),
  maxRestarts: z.number().int().min(0).max(100).default(5),
  role: z.enum(["view", "start"]).default("start"),
});

const routineSchema = z.strictObject({
  name,
  schedule: cronScheduleSchema,
  agent: agentProfileId.default("default"),
  cwd: absolutePath,
  prompt: z.string().min(1).max(100_000),
  mode: runModeSchema.default("build"),
  environment: name.optional(),
});

/** The dot's own research schedule on this server; off unless the user turns it on here. */
const serveDotSchema = z.strictObject({
  research: z.boolean().default(false),
});

export const serveConfigSchema = z.strictObject({
  version: z.literal(1),
  sidecars: z.array(sidecarSchema).max(16).default([]),
  routines: z.array(routineSchema).max(32).default([]),
  dot: serveDotSchema.default({ research: false }),
});

export type ServeConfig = z.infer<typeof serveConfigSchema>;
export type SidecarConfig = z.infer<typeof sidecarSchema>;
export type RoutineConfig = z.infer<typeof routineSchema>;

export const environmentSchema = z.strictObject({
  runner: name.optional(),
  setup: z.string().max(100_000).optional(),
  env: envMap.optional(),
  permissionProfile: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/u).optional(),
});

export const environmentsFileSchema = z.strictObject({
  version: z.literal(1),
  environments: z.record(name, environmentSchema).default({}),
});

export type EnvironmentProfile = z.infer<typeof environmentSchema>;
export type EnvironmentsFile = z.infer<typeof environmentsFileSchema>;

export const runnerSchema = z.strictObject({
  host: z.string().regex(/^[A-Za-z0-9.:_-]{1,253}$/u, "a host name or address"),
  port: z.number().int().min(1).max(65_535).default(22),
  user: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/u),
  identityFile: z.string().min(1).max(4096).optional(),
  knownHostsFile: z.string().min(1).max(4096).optional(),
  orvletCommand: z.string().min(1).max(4096).default("orvlet"),
  workspaceRoot: z.string().min(1).max(4096).default("~/orvlet-runs"),
});

export const runnersFileSchema = z.strictObject({
  version: z.literal(1),
  runners: z.record(name, runnerSchema).default({}),
});

export type RunnerConfig = z.infer<typeof runnerSchema>;
export type RunnersFile = z.infer<typeof runnersFileSchema>;

export const runnerSessionSchema = z.strictObject({
  runner: name,
  remoteSessionId: z.string().min(1).max(512),
  remoteCwd: z.string().min(1).max(4096),
  workspaceIdentity: z.string().min(1).max(4096),
  fromSessionId: z.string().min(1).max(512).optional(),
  createdAt: z.string(),
});

export const runnerSessionsFileSchema = z.strictObject({
  version: z.literal(1),
  sessions: z.array(runnerSessionSchema).max(1000).default([]),
});

export type RunnerSessionRecord = z.infer<typeof runnerSessionSchema>;

export class ConfigFileError extends Error {
  constructor(
    readonly filePath: string,
    message: string,
  ) {
    super(`${filePath}: ${message}`);
    this.name = "ConfigFileError";
  }
}

/** Reads and validates a JSON file; a missing file yields `fallback`. */
export async function readJsonFile<T>(filePath: string, schema: z.ZodType<T>, fallback: T): Promise<T> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw new ConfigFileError(filePath, `cannot be read (${(error as Error).message})`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ConfigFileError(filePath, "is not valid JSON");
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ConfigFileError(filePath, `${issue?.path.join(".") || "(root)"} ${issue?.message ?? "is invalid"}`);
  }
  return parsed.data;
}

export const readServeConfig = (env: NodeJS.ProcessEnv) =>
  readJsonFile(join(serveStateDir(env), "serve.json"), serveConfigSchema, {
    version: 1,
    sidecars: [],
    routines: [],
    dot: { research: false },
  });

export const environmentsFilePath = (env: NodeJS.ProcessEnv) => join(orvletCliDir(env), "environments.json");
export const runnersFilePath = (env: NodeJS.ProcessEnv) => join(orvletCliDir(env), "runners.json");
export const runnerSessionsFilePath = (env: NodeJS.ProcessEnv) => join(orvletCliDir(env), "runner-sessions.json");

export const readEnvironments = (env: NodeJS.ProcessEnv) =>
  readJsonFile(environmentsFilePath(env), environmentsFileSchema, { version: 1, environments: {} });

export const readRunners = (env: NodeJS.ProcessEnv) =>
  readJsonFile(runnersFilePath(env), runnersFileSchema, { version: 1, runners: {} });

export async function requireEnvironment(env: NodeJS.ProcessEnv, environmentName: string): Promise<EnvironmentProfile> {
  const file = await readEnvironments(env);
  const found = file.environments[environmentName];
  if (!found) throw new Error(`No environment named ${environmentName} in ${environmentsFilePath(env)}.`);
  return found;
}

export async function requireRunner(env: NodeJS.ProcessEnv, runnerName: string): Promise<RunnerConfig> {
  const file = await readRunners(env);
  const found = file.runners[runnerName];
  if (!found) throw new Error(`No runner named ${runnerName} in ${runnersFilePath(env)}.`);
  return found;
}
