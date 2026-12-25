// `orvlet env routine` (specs/remote-scheduled-routines.md, "From this Mac"): each subcommand is one
// SSH connection that runs the runner's own `orvlet routines …` and prints its answer. This Mac
// keeps no copy of the routines.

import { parseArgs } from "node:util";
import {
  describeConnectionFailure,
  exportLines,
  findRunnerEnvironment,
  hereDocument,
  runScriptOnRunner,
  runnerEnvironmentPaths,
  shFolder,
  shQuote,
  SSH_CONNECTION_FAILED_EXIT_CODE,
  type RunnerEnvironment,
} from "@orvlet/adapters/environments";
import { usage, writeLine, type EnvCommandContext } from "./env-command.js";

export const ENV_ROUTINE_USAGE = `Usage: orvlet env routine <command> <environment> ...

  add <environment> --name <name> --cron "<m h dom mon dow>" [--mode plan|build|edit]
      [--timeout-minutes <n>] <prompt | ->
  list <environment> [--json]
  runs <environment> [<id>] [--json]
  run-now <environment> <id>
  cancel <environment> <id> [<run id>]
  remove | enable | disable <environment> <id>
  schedule <environment> --install | --remove | --status
`;

async function readStdin(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString("utf8");
}

/** Runs `<orvlet> routines <args>` on the runner, in the environment's folder when it exists. */
export function buildRoutinesScript(environment: RunnerEnvironment, args: readonly string[], stdinText?: string): string {
  const orvlet = environment.orvletCommand ?? "orvlet";
  const command = `${orvlet} routines ${args.map(shQuote).join(" ")}`;
  const lines = [`cd ${shFolder(environment.directory)} 2>/dev/null || cd "$HOME"`, ...exportLines(environment.env)];
  if (stdinText === undefined) {
    lines.push(`${command} </dev/null`);
  } else {
    const document = hereDocument(stdinText);
    lines.push(`${command} ${document.start}`, document.body.trimEnd());
  }
  lines.push("");
  return lines.join("\n");
}

async function forward(context: EnvCommandContext, environment: RunnerEnvironment, args: readonly string[], stdinText?: string): Promise<number> {
  const result = await runScriptOnRunner(environment, buildRoutinesScript(environment, args, stdinText), {
    env: context.env,
    timeoutMs: 120_000,
    onStdout: (chunk) => context.stdout.write(chunk),
    onStderr: (chunk) => context.stderr.write(chunk),
  });
  if (result.exitCode === SSH_CONNECTION_FAILED_EXIT_CODE) writeLine(context.stderr, describeConnectionFailure(result));
  if (result.timedOut) writeLine(context.stderr, "The runner did not answer within two minutes.");
  return result.exitCode ?? 1;
}

export async function runEnvRoutineCommand(context: EnvCommandContext, args: readonly string[]): Promise<number> {
  const [command, name, ...rest] = args;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    context.stdout.write(ENV_ROUTINE_USAGE);
    return 0;
  }
  if (!name) return usage(context, `orvlet env routine ${command} <environment> ...`);
  const environment = await findRunnerEnvironment(runnerEnvironmentPaths(context.env).file, name);
  switch (command) {
    case "add": {
      const { values, positionals } = parseArgs({
        args: [...rest],
        allowPositionals: true,
        options: {
          name: { type: "string" },
          cron: { type: "string" },
          mode: { type: "string" },
          "timeout-minutes": { type: "string" },
        },
      });
      if (!values.name || !values.cron || positionals.length === 0) {
        return usage(context, 'orvlet env routine add <environment> --name <name> --cron "<m h dom mon dow>" [options] <prompt | ->');
      }
      const prompt = positionals.length === 1 && positionals[0] === "-" ? await readStdin(context.stdin) : positionals.join(" ");
      const remoteArgs = [
        "add",
        "--name",
        values.name,
        "--cron",
        values.cron,
        ...(values.mode ? ["--mode", values.mode] : []),
        ...(values["timeout-minutes"] ? ["--timeout-minutes", values["timeout-minutes"]] : []),
        // The runner runs the routine without this Mac, so it keeps the environment's variables.
        ...Object.entries(environment.env ?? {}).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
        "-",
      ];
      return await forward(context, environment, remoteArgs, prompt);
    }
    case "list":
      return await forward(context, environment, ["list", ...rest.filter((arg) => arg === "--json")]);
    case "runs":
      return await forward(context, environment, ["runs", ...rest]);
    case "run-now":
      if (!rest[0]) return usage(context, "orvlet env routine run-now <environment> <id>");
      return await forward(context, environment, ["run", rest[0], "--detach"]);
    case "cancel":
      if (!rest[0]) return usage(context, "orvlet env routine cancel <environment> <id> [<run id>]");
      return await forward(context, environment, ["cancel", rest[0], ...(rest[1] ? [rest[1]] : [])]);
    case "remove":
    case "enable":
    case "disable":
      if (!rest[0]) return usage(context, `orvlet env routine ${command} <environment> <id>`);
      return await forward(context, environment, [command, rest[0]]);
    case "schedule": {
      const flag = rest[0];
      const action = flag === "--install" ? "install" : flag === "--remove" ? "remove" : flag === "--status" ? "status" : undefined;
      if (!action) return usage(context, "orvlet env routine schedule <environment> --install | --remove | --status");
      return await forward(context, environment, ["cron", action]);
    }
    default:
      writeLine(context.stderr, `Unknown routine command: ${command}`);
      context.stderr.write(ENV_ROUTINE_USAGE);
      return 2;
  }
}
