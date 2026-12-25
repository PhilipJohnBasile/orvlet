// `orvlet env` (specs/cloud-environment-profiles.md, specs/remote-exec-environments.md,
// specs/cloud-runner-sessions.md, specs/remote-scheduled-routines.md): runner environments on
// machines the user owns, reached with the system ssh.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  buildCheckScript,
  REMOTE_TIMEOUT_MARKER,
  runRemoteCommand,
  buildProvisionScript,
  findRunnerEnvironment,
  parseRunnerEnvironment,
  readProvisionStates,
  readRunnerEnvironments,
  recordProvisionState,
  runScriptOnRunner,
  runnerEnvironmentPaths,
  runnerIdentity,
  SSH_CONNECTION_FAILED_EXIT_CODE,
  updateRunnerEnvironments,
  type RunnerEnvironment,
} from "@orvlet/adapters/environments";

export interface EnvCommandContext {
  argv: readonly string[];
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
}

export const ENV_USAGE = `Usage: orvlet env <command>

Runner environments: folders on machines you own, reached with your own SSH.

  list [--json]                         List environments
  show <name> [--json]                  Show one environment
  add <name> --host <destination> --dir <folder> [options]
                                        Add an environment (--port, --identity-file, --ssh-config,
                                        --repository, --ref, --setup-file, --env NAME=value,
                                        --orvlet-command, --description, --replace)
  remove <name>                         Remove an environment (nothing on the runner changes)
  check <name>                          Connect and report the runner
  provision <name>                      Create the folder, clone the repository, run the setup script
  exec <name> [--timeout <s>] -- <cmd>  Run a command in the environment's folder
  run <name> [options] [<instruction>|-]
                                        Move a task to the runner (--from-session, --continue, --mode)
  tasks [<name>] [--json]               List runner tasks
  task <id> [--json]                    Show a runner task
  fetch <id>                            Bring a finished runner task back as a local branch
  diff <id> [--stat]                    Show the runner's changes (after fetch)
  apply <id>                            Apply the runner's changes to your working tree (after fetch)
  routine <command> ...                 Routines on the runner (orvlet env routine --help)
`;

export const EXIT_USAGE = 2;
export const EXIT_TIMEOUT = 124;

export function writeLine(stream: NodeJS.WritableStream, text: string): void {
  stream.write(text.endsWith("\n") ? text : `${text}\n`);
}

function parseEnvAssignments(values: readonly string[] | undefined): Record<string, string> | undefined {
  if (!values || values.length === 0) return undefined;
  const env: Record<string, string> = {};
  for (const value of values) {
    const equals = value.indexOf("=");
    if (equals <= 0) throw new Error(`--env needs NAME=value, got "${value}".`);
    env[value.slice(0, equals)] = value.slice(equals + 1);
  }
  return env;
}

function describeEnvironment(environment: RunnerEnvironment): string[] {
  return [
    `${environment.name}  ${runnerIdentity(environment)}`,
    ...(environment.description ? [`  ${environment.description}`] : []),
    ...(environment.repository ? [`  repository: ${environment.repository}${environment.ref ? ` (${environment.ref})` : ""}`] : []),
    ...(environment.setup ? [`  setup script: ${environment.setup.split("\n").length} line(s)`] : []),
    ...(environment.env && Object.keys(environment.env).length > 0 ? [`  variables: ${Object.keys(environment.env).join(", ")}`] : []),
    `  orvlet on the runner: ${environment.orvletCommand ?? "orvlet"}`,
  ];
}

async function listCommand(context: EnvCommandContext, args: readonly string[]): Promise<number> {
  const { values } = parseArgs({ args: [...args], options: { json: { type: "boolean" } }, allowPositionals: false });
  const paths = runnerEnvironmentPaths(context.env);
  const environments = await readRunnerEnvironments(paths.file);
  const states = await readProvisionStates(paths.state);
  if (values.json) {
    writeLine(context.stdout, JSON.stringify({ environments: environments.map((environment) => ({ ...environment, identity: runnerIdentity(environment), provision: states[environment.name] ?? null })) }));
    return 0;
  }
  if (environments.length === 0) {
    writeLine(context.stdout, "No runner environments. Add one with orvlet env add <name> --host <destination> --dir <folder>.");
    return 0;
  }
  for (const environment of environments) {
    const state = states[environment.name];
    const provisioned =
      state && state.identity === runnerIdentity(environment)
        ? `provisioned ${state.provisionedAt}${state.exitCode === 0 ? "" : ` (setup exit code ${state.exitCode ?? "unknown"})`}`
        : "not provisioned";
    writeLine(context.stdout, `${environment.name}\t${runnerIdentity(environment)}\t${provisioned}`);
  }
  return 0;
}

async function showCommand(context: EnvCommandContext, args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: [...args], options: { json: { type: "boolean" } }, allowPositionals: true });
  const name = positionals[0];
  if (!name || positionals.length > 1) return usage(context, "orvlet env show <name> [--json]");
  const paths = runnerEnvironmentPaths(context.env);
  const environment = await findRunnerEnvironment(paths.file, name);
  const state = (await readProvisionStates(paths.state))[name];
  if (values.json) {
    writeLine(context.stdout, JSON.stringify({ ...environment, identity: runnerIdentity(environment), provision: state ?? null }));
    return 0;
  }
  for (const line of describeEnvironment(environment)) writeLine(context.stdout, line);
  if (state && state.identity === runnerIdentity(environment)) {
    writeLine(context.stdout, `  provisioned ${state.provisionedAt}, setup exit code ${state.exitCode ?? "unknown"}`);
  } else {
    writeLine(context.stdout, "  not provisioned");
  }
  return 0;
}

async function addCommand(context: EnvCommandContext, args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      host: { type: "string" },
      dir: { type: "string" },
      port: { type: "string" },
      "identity-file": { type: "string" },
      "ssh-config": { type: "string" },
      repository: { type: "string" },
      ref: { type: "string" },
      "setup-file": { type: "string" },
      env: { type: "string", multiple: true },
      "orvlet-command": { type: "string" },
      description: { type: "string" },
      replace: { type: "boolean" },
    },
  });
  const name = positionals[0];
  if (!name || positionals.length > 1 || !values.host || !values.dir) {
    return usage(context, "orvlet env add <name> --host <destination> --dir <folder> [options]");
  }
  const setup = values["setup-file"] ? await readFile(values["setup-file"], "utf8") : undefined;
  const port = values.port === undefined ? undefined : Number(values.port);
  const environment = parseRunnerEnvironment({
    name,
    host: values.host,
    directory: values.dir,
    ...(port === undefined ? {} : { port }),
    ...(values["identity-file"] ? { identityFile: values["identity-file"] } : {}),
    ...(values["ssh-config"] ? { sshConfigFile: values["ssh-config"] } : {}),
    ...(values.repository ? { repository: values.repository } : {}),
    ...(values.ref ? { ref: values.ref } : {}),
    ...(setup !== undefined ? { setup } : {}),
    ...(parseEnvAssignments(values.env) ? { env: parseEnvAssignments(values.env) } : {}),
    ...(values["orvlet-command"] ? { orvletCommand: values["orvlet-command"] } : {}),
    ...(values.description ? { description: values.description } : {}),
  });
  const paths = runnerEnvironmentPaths(context.env);
  // One locked read-modify-write, shared with desktop Settings, so neither loses the other's profile.
  const outcome = await updateRunnerEnvironments(paths.file, (environments) => {
    const existing = environments.findIndex((candidate) => candidate.name === name);
    if (existing >= 0 && !values.replace) return { environments, result: "exists" as const };
    const next = existing >= 0 ? environments.map((candidate, index) => (index === existing ? environment : candidate)) : [...environments, environment];
    return { environments: next, result: existing >= 0 ? ("Replaced" as const) : ("Added" as const) };
  });
  if (outcome === "exists") {
    writeLine(context.stderr, `An environment named ${name} already exists. Use --replace to change it.`);
    return 1;
  }
  writeLine(context.stdout, `${outcome} ${name} (${runnerIdentity(environment)}). Next: orvlet env check ${name}`);
  return 0;
}

async function removeCommand(context: EnvCommandContext, args: readonly string[]): Promise<number> {
  const name = args[0];
  if (!name || args.length > 1) return usage(context, "orvlet env remove <name>");
  const paths = runnerEnvironmentPaths(context.env);
  const removed = await updateRunnerEnvironments(paths.file, (environments) => {
    const next = environments.filter((environment) => environment.name !== name);
    return { environments: next.length === environments.length ? environments : next, result: next.length !== environments.length };
  });
  if (!removed) {
    writeLine(context.stderr, `No runner environment named ${name}.`);
    return 1;
  }
  writeLine(context.stdout, `Removed ${name}. Nothing on the runner was changed.`);
  return 0;
}

async function checkCommand(context: EnvCommandContext, args: readonly string[]): Promise<number> {
  const name = args[0];
  if (!name || args.length > 1) return usage(context, "orvlet env check <name>");
  const environment = await findRunnerEnvironment(runnerEnvironmentPaths(context.env).file, name);
  const result = await runScriptOnRunner(environment, buildCheckScript(environment), { timeoutMs: 60_000, env: context.env });
  if (result.exitCode !== 0) {
    context.stderr.write(result.stderr);
    writeLine(context.stderr, `Could not check ${name} (${runnerIdentity(environment)}).`);
    return result.exitCode ?? 1;
  }
  const facts = Object.fromEntries(
    result.stdout
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
  writeLine(context.stdout, `Connected to ${name} (${runnerIdentity(environment)}).`);
  writeLine(context.stdout, `System: ${facts.system || "unknown"}`);
  writeLine(context.stdout, `Git: ${facts.git || "unknown"}`);
  writeLine(context.stdout, `Folder: ${facts.folder === "exists" ? "exists" : `missing (run orvlet env provision ${name})`}`);
  writeLine(context.stdout, `Orvlet: ${facts.orvlet || "not found"}`);
  return 0;
}

async function provisionCommand(context: EnvCommandContext, args: readonly string[]): Promise<number> {
  const name = args[0];
  if (!name || args.length > 1) return usage(context, "orvlet env provision <name>");
  const paths = runnerEnvironmentPaths(context.env);
  const environment = await findRunnerEnvironment(paths.file, name);
  const result = await runScriptOnRunner(environment, buildProvisionScript(environment), {
    env: context.env,
    maxBytes: 64 * 1024,
    onStdout: (chunk) => context.stdout.write(chunk),
    onStderr: (chunk) => context.stderr.write(chunk),
  });
  if (result.exitCode === SSH_CONNECTION_FAILED_EXIT_CODE) {
    writeLine(context.stderr, `Could not connect to ${name}; nothing was recorded.`);
    return result.exitCode;
  }
  await recordProvisionState(paths.state, name, {
    identity: runnerIdentity(environment),
    provisionedAt: new Date().toISOString(),
    ...(environment.setup ? { setupSha256: createHash("sha256").update(environment.setup).digest("hex") } : {}),
    exitCode: result.exitCode,
  });
  if (result.exitCode !== 0) writeLine(context.stderr, `Provisioning ${name} failed with exit code ${result.exitCode ?? "unknown"}.`);
  return result.exitCode ?? 1;
}

async function execCommand(context: EnvCommandContext, args: readonly string[]): Promise<number> {
  const separator = args.indexOf("--");
  const before = separator < 0 ? args : args.slice(0, separator);
  const command = separator < 0 ? "" : args.slice(separator + 1).join(" ").trim();
  const { values, positionals } = parseArgs({ args: [...before], options: { timeout: { type: "string" } }, allowPositionals: true });
  const name = positionals[0];
  if (!name || positionals.length > 1 || !command) return usage(context, "orvlet env exec <name> [--timeout <seconds>] -- <command>");
  const timeoutSeconds = values.timeout === undefined ? undefined : Number(values.timeout);
  if (timeoutSeconds !== undefined && !(timeoutSeconds > 0)) return usage(context, "--timeout needs a number of seconds");
  const environment = await findRunnerEnvironment(runnerEnvironmentPaths(context.env).file, name);
  const result = await runRemoteCommand(environment, command, {
    env: context.env,
    maxBytes: 64 * 1024,
    ...(timeoutSeconds ? { timeoutMs: timeoutSeconds * 1000 } : {}),
    onStdout: (chunk) => context.stdout.write(chunk),
    onStderr: (chunk) => {
      // The runner's own timeout note is replaced by the sentence below.
      if (!chunk.toString("utf8").includes(REMOTE_TIMEOUT_MARKER)) context.stderr.write(chunk);
    },
  });
  if (result.commandTimedOut) {
    writeLine(context.stderr, `The command did not finish within ${timeoutSeconds} s and was stopped.`);
    return EXIT_TIMEOUT;
  }
  return result.exitCode ?? 1;
}

export function usage(context: EnvCommandContext, text: string): number {
  writeLine(context.stderr, `Usage: ${text}`);
  return EXIT_USAGE;
}

export async function runEnvCommand(context: EnvCommandContext): Promise<number> {
  const [command, ...rest] = context.argv;
  try {
    switch (command) {
      case undefined:
      case "--help":
      case "-h":
      case "help":
        context.stdout.write(ENV_USAGE);
        return 0;
      case "list":
        return await listCommand(context, rest);
      case "show":
        return await showCommand(context, rest);
      case "add":
        return await addCommand(context, rest);
      case "remove":
        return await removeCommand(context, rest);
      case "check":
        return await checkCommand(context, rest);
      case "provision":
        return await provisionCommand(context, rest);
      case "exec":
        return await execCommand(context, rest);
      case "run":
      case "tasks":
      case "task":
      case "fetch":
      case "diff":
      case "apply": {
        const { runRunnerTaskCommand } = await import("./runner-tasks-command.js");
        return await runRunnerTaskCommand(context, command, rest);
      }
      case "routine": {
        const { runEnvRoutineCommand } = await import("./env-routine-command.js");
        return await runEnvRoutineCommand(context, rest);
      }
      default:
        writeLine(context.stderr, `Unknown env command: ${command}`);
        context.stderr.write(ENV_USAGE);
        return EXIT_USAGE;
    }
  } catch (error) {
    writeLine(context.stderr, error instanceof Error ? error.message : String(error));
    return 1;
  }
}
