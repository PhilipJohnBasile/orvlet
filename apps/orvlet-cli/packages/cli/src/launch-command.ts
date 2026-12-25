// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// `orvlet launch <harness> --print` (ledger row 2191, specs/flint-model-library.md, "Print-only harness
// launch"): prints the environment variables and the command line that start a coding harness (Claude
// Code, Codex, OpenCode, Pi, Hermes, Goose, Aider) against a local model server, and starts nothing. A key
// is read only from the environment variable named by --key-env and is printed as that variable's name.
import { parseArgs } from "node:util";
import {
  AGENT_LAUNCHER_TARGETS,
  agentLauncherModelSchema,
  agentLauncherProtocolError,
  buildAgentLauncherCommand,
  displayLauncherCommand,
  getAgentLauncherTarget,
  normalizeAgentLauncherEndpoint,
  type AgentLauncherProtocol,
} from "@orvlet/shared/agent-launchers";

const USAGE = `Usage: orvlet launch <harness> --print [--url <base URL>] [--model <id>] [--protocol openai-chat|openai-responses|anthropic-messages] [--key-env <VAR>]
Prints the environment variables and the command line for the harness against a local model server;
it starts no process and contacts no server. Harnesses: ${AGENT_LAUNCHER_TARGETS.map((target) => target.id).join(", ")}.
Defaults: --url http://127.0.0.1:11500/v1 --model flint (a local rec server). Only loopback and local-network URLs are accepted.
--key-env names an environment variable holding the server's key; the printed output refers to it as $VAR.
Without --print nothing is launched: this command only prints.
`;

export interface LaunchCommandContext {
  readonly argv: readonly string[];
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
  readonly env: NodeJS.ProcessEnv;
}

function isLocalNetworkUrl(value: string): boolean {
  const host = new URL(value).hostname;
  return (
    ["127.0.0.1", "localhost", "[::1]"].includes(host) ||
    host.endsWith(".local") ||
    /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/u.test(host)
  );
}

const LAUNCH_OPTIONS = {
  print: { type: "boolean" },
  url: { type: "string" },
  model: { type: "string" },
  protocol: { type: "string" },
  "key-env": { type: "string" },
  help: { type: "boolean" },
} as const;

export function runLaunchCommand(context: LaunchCommandContext): number {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof LAUNCH_OPTIONS; allowPositionals: true; strict: true }>>;
  try {
    parsed = parseArgs({ args: [...context.argv], options: LAUNCH_OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    context.stderr.write(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help === true) {
    context.stdout.write(USAGE);
    return 0;
  }
  const target = positionals[0] ? getAgentLauncherTarget(positionals[0]) : undefined;
  if (!target || positionals.length !== 1) {
    context.stderr.write(`Choose one harness.\n${USAGE}`);
    return 2;
  }
  if (values.print !== true) {
    context.stderr.write(`orvlet launch only prints in this build: add --print. Nothing was started.\n${USAGE}`);
    return 2;
  }
  try {
    const protocol = (values.protocol ?? target.protocols[0]) as AgentLauncherProtocol;
    const protocolError = agentLauncherProtocolError(target, protocol);
    if (protocolError) throw new Error(protocolError);
    const model = agentLauncherModelSchema.parse(values.model ?? "flint");
    const endpoint = normalizeAgentLauncherEndpoint({ baseUrl: values.url ?? "http://127.0.0.1:11500/v1", protocol }, isLocalNetworkUrl);
    const keyVariable = values["key-env"];
    if (keyVariable !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(keyVariable)) throw new Error("--key-env must be an environment variable name.");
    const key = keyVariable ? context.env[keyVariable] : undefined;
    if (keyVariable && !key) throw new Error(`The environment variable ${keyVariable} is not set.`);
    const command = buildAgentLauncherCommand({ target, endpoint, model, mode: "launch", ...(key ? { apiKey: key } : {}) });
    // The key is never printed: wherever it appears it is shown as a reference to its variable.
    const hide = (text: string) => (key && keyVariable ? text.split(key).join(`$${keyVariable}`) : text);
    const lines = [`# ${target.title} against ${endpoint.base} (model ${model}); nothing was started`, ...Object.entries(command.env).map(([name, value]) => `export ${name}=${hide(JSON.stringify(value))}`), hide(displayLauncherCommand({ ...command, env: {} })), ""];
    context.stdout.write(lines.join("\n"));
    return 0;
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}
