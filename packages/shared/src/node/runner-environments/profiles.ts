// Runner environment profiles (specs/cloud-environment-profiles.md): the user-level file
// ~/.orvlet/cli/runner-environments.json and the provisioning state next to it. Plain JSON, mode 0600,
// replaced atomically; a file that does not parse is reported and never overwritten. This is the one
// implementation used by `orvlet env` and the desktop Local Host
// (specs/cloud-runner-environments-row944-v153.md, "One implementation").

import { randomBytes } from "node:crypto";
import { link, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { withFileLock } from "../privateFilePersistence.js";

export const ENVIRONMENT_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/u;
const HOST_PATTERN = /^[A-Za-z0-9._@:[\]-]+$/u;
const DIRECTORY_PATTERN = /^(?:\/|~\/)[A-Za-z0-9._/+@-]*$/u;
const REF_PATTERN = /^[A-Za-z0-9._/-]+$/u;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const ORVLET_COMMAND_PATTERN = /^[A-Za-z0-9 ._/~+=:@-]+$/u;
const SECRET_NAME_PART = /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD)(?:_|$)/iu;
export const SECRET_VARIABLE_MESSAGE =
  "Keep secrets on the runner (its shell profile or secret store); runner-environments.json is not a secret store.";

const absolutePath = z
  .string()
  .max(4096)
  .refine((value) => isAbsolute(value), { message: "Use an absolute path" });

export const runnerEnvironmentSchema = z
  .object({
    name: z.string().regex(ENVIRONMENT_NAME_PATTERN, "Use lowercase letters, digits, '.', '_' and '-' (at most 63)"),
    host: z
      .string()
      .min(1)
      .max(255)
      .regex(HOST_PATTERN, "Use an SSH destination such as user@host or an alias from your SSH configuration")
      .refine((value) => !value.startsWith("-"), { message: "A host cannot start with '-'" }),
    port: z.number().int().min(1).max(65_535).optional(),
    identityFile: absolutePath.optional(),
    sshConfigFile: absolutePath.optional(),
    directory: z
      .string()
      .max(1024)
      .regex(DIRECTORY_PATTERN, "Use an absolute folder (/…) or one in the home folder (~/…) with letters, digits, '.', '_', '-', '/', '+' or '@'")
      .refine((value) => !value.split("/").includes(".."), { message: "The folder cannot contain '..'" }),
    repository: z
      .string()
      .min(1)
      .max(2048)
      .refine((value) => !/\s/u.test(value) && !value.startsWith("-"), { message: "Use a Git URL or path without spaces" })
      .optional(),
    ref: z
      .string()
      .max(255)
      .regex(REF_PATTERN, "Use a branch or tag name")
      .refine((value) => !value.startsWith("-"), { message: "A ref cannot start with '-'" })
      .optional(),
    setup: z.string().max(64 * 1024).optional(),
    env: z
      .record(z.string().regex(ENV_NAME_PATTERN, "Variable names use letters, digits and '_'"), z.string().max(4096))
      .refine((value) => Object.keys(value).length <= 64, { message: "At most 64 variables" })
      .refine((value) => !Object.keys(value).some((name) => SECRET_NAME_PART.test(name)), {
        message: SECRET_VARIABLE_MESSAGE,
      })
      .optional(),
    orvletCommand: z.string().min(1).max(512).regex(ORVLET_COMMAND_PATTERN, "Use a command without shell special characters").optional(),
    /** Remote code mode (specs/remote-code-mode.md): RunCode programs may run on this runner. */
    codeMode: z.boolean().optional(),
    /** The runner's Node for code mode (default `node`; Node 22 or later). */
    nodeCommand: z.string().min(1).max(512).regex(ORVLET_COMMAND_PATTERN, "Use a command without shell special characters").optional(),
    description: z.string().max(200).optional(),
  })
  .strict();
export type RunnerEnvironment = z.infer<typeof runnerEnvironmentSchema>;

const environmentsFileSchema = z
  .object({
    version: z.literal(1),
    environments: z.array(runnerEnvironmentSchema).max(256),
  })
  .strict()
  .superRefine((file, context) => {
    const seen = new Set<string>();
    for (const environment of file.environments) {
      if (seen.has(environment.name)) {
        context.addIssue({ code: "custom", message: `The environment name ${environment.name} is used twice` });
      }
      seen.add(environment.name);
    }
  });

export interface RunnerEnvironmentPaths {
  file: string;
  state: string;
  runnerTasks: string;
}

/** Files under ~/.orvlet/cli of the user running this CLI (HOME wins, like the rest of the CLI). */
export function runnerEnvironmentPaths(env: NodeJS.ProcessEnv = process.env): RunnerEnvironmentPaths {
  const home = env.HOME?.trim() || homedir();
  const root = join(home, ".orvlet", "cli");
  return {
    file: join(root, "runner-environments.json"),
    state: join(root, "environments-state.json"),
    runnerTasks: join(root, "runner-tasks.json"),
  };
}

export class RunnerEnvironmentFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunnerEnvironmentFileError";
  }
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue.message}`)
    .join("; ");
}

/** Parses one profile, for `orvlet env add` and Settings; throws a readable error. */
export function parseRunnerEnvironment(value: unknown): RunnerEnvironment {
  const parsed = runnerEnvironmentSchema.safeParse(value);
  if (!parsed.success) throw new RunnerEnvironmentFileError(describeIssues(parsed.error));
  return parsed.data;
}

function parseEnvironmentJson(text: string, path: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new RunnerEnvironmentFileError(`${path} is not valid: it is not JSON.`);
  }
}

function validatedEnvironments(json: unknown, path: string): RunnerEnvironment[] {
  const parsed = environmentsFileSchema.safeParse(json);
  if (!parsed.success) throw new RunnerEnvironmentFileError(`${path} is not valid: ${describeIssues(parsed.error)}`);
  return parsed.data.environments;
}

/** Copies only the legacy SSH schema, preserving the source and never replacing a destination. */
async function migrateRunnerEnvironments(path: string): Promise<boolean> {
  if (basename(path) !== "runner-environments.json") return false;
  const legacy = join(dirname(path), "environments.json");
  let bytes: Buffer;
  try {
    bytes = await readFile(legacy);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const json = parseEnvironmentJson(bytes.toString("utf8"), legacy);
  // The object-form file belongs to the headless environment command. Never reinterpret its data.
  if (json && typeof json === "object" && !Array.isArray(json)) {
    const environments = (json as { environments?: unknown }).environments;
    if (environments && typeof environments === "object" && !Array.isArray(environments)) return false;
  }
  validatedEnvironments(json, legacy);
  const temporary = `${path}.${randomBytes(12).toString("hex")}.tmp`;
  let created = false;
  try {
    await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" });
    created = true;
    try {
      await link(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // A concurrent writer won. The caller reads and validates that file, never our stale copy.
    }
  } finally {
    if (created) await rm(temporary, { force: true });
  }
  return true;
}

export async function readRunnerEnvironments(path: string): Promise<RunnerEnvironment[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (!(await migrateRunnerEnvironments(path))) return [];
    text = await readFile(path, "utf8");
  }
  return validatedEnvironments(parseEnvironmentJson(text, path), path);
}

/** Writes a private JSON file through a temporary file and a rename. */
export async function writePrivateJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export async function writeRunnerEnvironments(path: string, environments: readonly RunnerEnvironment[]): Promise<void> {
  const file = environmentsFileSchema.parse({ version: 1, environments });
  await withFileLock(path, () => writePrivateJson(path, file));
}

/**
 * Mutates profiles under the same cross-process lock used by the CLI and desktop Local Host. Returning
 * the array it was given (the same instance) writes nothing, so a refused change leaves the file as is.
 */
export async function updateRunnerEnvironments<T>(
  path: string,
  update: (environments: RunnerEnvironment[]) => Promise<{ environments: RunnerEnvironment[]; result: T }> | { environments: RunnerEnvironment[]; result: T },
): Promise<T> {
  return withFileLock(path, async () => {
    const current = await readRunnerEnvironments(path);
    const { environments, result } = await update(current);
    if (environments === current) return result;
    const file = environmentsFileSchema.parse({ version: 1, environments });
    await writePrivateJson(path, file);
    return result;
  });
}

/** Serializes profile edits, connection checks and provisioning for one named runner across Hosts. */
export function withRunnerEnvironmentOperationLock<T>(
  profilesPath: string,
  name: string,
  operation: () => Promise<T>,
): Promise<T> {
  if (!ENVIRONMENT_NAME_PATTERN.test(name)) throw new RunnerEnvironmentFileError("Invalid runner environment name.");
  return withFileLock(`${profilesPath}.${name}.operation`, operation);
}

export async function findRunnerEnvironment(path: string, name: string): Promise<RunnerEnvironment> {
  const environments = await readRunnerEnvironments(path);
  const found = environments.find((environment) => environment.name === name);
  if (!found) {
    const known = environments.map((environment) => environment.name).join(", ");
    throw new RunnerEnvironmentFileError(`No runner environment named ${name}.${known ? ` Known: ${known}.` : " Add one in Settings > Environments or with orvlet env add."}`);
  }
  return found;
}

/** `ssh://<host>[:<port>]/<directory>`: recorded with everything that happened on the runner. */
export function runnerIdentity(environment: Pick<RunnerEnvironment, "host" | "port" | "directory">): string {
  const port = environment.port === undefined ? "" : `:${environment.port}`;
  const directory = environment.directory.startsWith("/") ? environment.directory : `/${environment.directory}`;
  return `ssh://${environment.host}${port}${directory}`;
}

// ── Provisioning state ────────────────────────────────────────────────────────

export const provisionStateSchema = z.object({
  identity: z.string(),
  provisionedAt: z.string(),
  setupSha256: z.string().optional(),
  exitCode: z.number().int().nullable(),
}).passthrough();
export type ProvisionState = z.infer<typeof provisionStateSchema>;

export async function readProvisionStates(path: string): Promise<Record<string, ProvisionState>> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const parsed = z.record(z.string(), provisionStateSchema).safeParse(parseEnvironmentJson(text, path));
  if (!parsed.success) {
    throw new RunnerEnvironmentFileError(`${path} is not valid: invalid provisioning receipt fields.`);
  }
  return parsed.data;
}

export async function recordProvisionState(path: string, name: string, state: ProvisionState): Promise<void> {
  const validated = provisionStateSchema.safeParse(state);
  if (!validated.success) throw new RunnerEnvironmentFileError("The provisioning receipt is not valid.");
  await withFileLock(path, async () => {
    const states = await readProvisionStates(path);
    states[name] = validated.data;
    await writePrivateJson(path, states);
  });
}
