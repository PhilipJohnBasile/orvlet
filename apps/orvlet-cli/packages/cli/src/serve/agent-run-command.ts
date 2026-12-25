// `orvlet agent run` (specs/headless-server.md): a non-interactive ACP session on this Mac or on a
// runner, driven by a prompt or a workflow spec. Exit 0 when every turn ended normally, 1 when a turn
// did not, 2 for usage or configuration errors.
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { localAcpCommand, runnerAcpCommand, runSetupScript } from "./acp-launch.js";
import { AcpSessionClient, type AcpPermissionRequest } from "./acp-session.js";
import { requireEnvironment, requireRunner, type EnvironmentProfile, type RunnerConfig } from "./config-files.js";
import { askOnTerminal, denyAnswer, type ApprovalPolicy } from "./terminal-approvals.js";

export interface AgentCommandContext {
  argv: readonly string[];
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: () => string;
  version: string;
}

export const AGENT_RUN_USAGE = `Usage: orvlet agent run (--prompt <text> | --spec <workflow.yaml|.json>) [--agent <id>] [--mode build|edit|plan]
                        [--cwd <dir>] [--environment <name>] [--runner <name>] [--mcp <json>]...
                        [--approvals deny|ask] [--json]

Runs the agent without the terminal UI. Approvals are denied unless --approvals ask answers them on
this terminal. With --runner the session runs on that SSH runner with the runner's own models.
`;

class UsageError extends Error {}

interface AgentRunOptions {
  prompt?: string;
  spec?: string;
  agent?: string;
  mode?: "build" | "edit" | "plan";
  cwd?: string;
  environment?: string;
  runner?: string;
  mcp: unknown[];
  approvals: ApprovalPolicy;
  json: boolean;
}

function parseOptions(argv: readonly string[]): AgentRunOptions {
  const options: AgentRunOptions = { mcp: [], approvals: "deny", json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined) throw new UsageError(`${arg} needs a value.`);
      index += 1;
      return next;
    };
    switch (arg) {
      case "--prompt": options.prompt = value(); break;
      case "--spec": options.spec = value(); break;
      case "--agent": options.agent = value(); break;
      case "--mode": {
        const mode = value();
        if (mode !== "build" && mode !== "edit" && mode !== "plan") throw new UsageError("--mode is build, edit or plan.");
        options.mode = mode;
        break;
      }
      case "--cwd": options.cwd = value(); break;
      case "--environment": options.environment = value(); break;
      case "--runner": options.runner = value(); break;
      case "--mcp":
        try {
          options.mcp.push(JSON.parse(value()));
        } catch {
          throw new UsageError("--mcp takes one ACP McpServer JSON object.");
        }
        break;
      case "--approvals": {
        const policy = value();
        if (policy !== "deny" && policy !== "ask") throw new UsageError("--approvals is deny or ask.");
        options.approvals = policy;
        break;
      }
      case "--json": options.json = true; break;
      default: throw new UsageError(`Unknown option: ${arg}`);
    }
  }
  if ((options.prompt === undefined) === (options.spec === undefined)) throw new UsageError("Pass exactly one of --prompt or --spec.");
  return options;
}

interface Plan {
  steps: Array<{ prompt: string; mode?: "build" | "edit" | "plan" }>;
  agent?: string;
  mode: "build" | "edit" | "plan";
  cwd: string;
  environment?: string;
  runner?: string;
  mcpServers: unknown[];
}

async function buildPlan(options: AgentRunOptions, context: AgentCommandContext): Promise<Plan> {
  if (options.prompt !== undefined) {
    return {
      steps: [{ prompt: options.prompt }],
      ...(options.agent ? { agent: options.agent } : {}),
      mode: options.mode ?? "build",
      cwd: options.cwd ?? context.cwd(),
      ...(options.environment ? { environment: options.environment } : {}),
      ...(options.runner ? { runner: options.runner } : {}),
      mcpServers: options.mcp,
    };
  }
  const specPath = resolve(context.cwd(), options.spec!);
  const { parseAgentWorkflowSpec } = await import("@orvlet/bootstrap/workflow-spec");
  const spec = parseAgentWorkflowSpec(await readFile(specPath, "utf8"), specPath);
  const runner = options.runner ?? spec.runner;
  const specCwd = spec.cwd === undefined ? undefined : runner || isAbsolute(spec.cwd) ? spec.cwd : resolve(dirname(specPath), spec.cwd);
  const agent = options.agent ?? spec.agent;
  const environment = options.environment ?? spec.environment;
  return {
    steps: spec.steps,
    ...(agent ? { agent } : {}),
    mode: options.mode ?? spec.mode ?? "build",
    cwd: options.cwd ?? specCwd ?? context.cwd(),
    ...(environment ? { environment } : {}),
    ...(runner ? { runner } : {}),
    mcpServers: [...(spec.mcpServers ?? []), ...options.mcp],
  };
}

export async function runAgentCommand(context: AgentCommandContext): Promise<number> {
  const [action, ...rest] = context.argv;
  if (action !== "run") {
    context.stderr.write(AGENT_RUN_USAGE);
    return action === "--help" || action === "-h" ? 0 : 2;
  }
  if (rest.includes("--help") || rest.includes("-h")) {
    context.stdout.write(AGENT_RUN_USAGE);
    return 0;
  }
  let plan: Plan;
  let profile: EnvironmentProfile | undefined;
  let runner: RunnerConfig | undefined;
  let options: AgentRunOptions;
  try {
    options = parseOptions(rest);
    plan = await buildPlan(options, context);
    if (plan.environment) profile = await requireEnvironment(context.env, plan.environment);
    const runnerName = plan.runner ?? profile?.runner;
    if (runnerName) runner = await requireRunner(context.env, runnerName);
    if (runner) {
      if (!isAbsolute(plan.cwd)) throw new UsageError("With a runner, --cwd (or the spec's cwd) is an absolute path on the runner.");
      if (options.cwd === undefined && plan.cwd === context.cwd()) throw new UsageError("With a runner, pass --cwd with a folder on the runner.");
    } else {
      plan.cwd = await realpath(resolve(context.cwd(), plan.cwd));
      if (!(await stat(plan.cwd)).isDirectory()) throw new UsageError(`Not a folder: ${plan.cwd}`);
    }
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  return executePlan(plan, profile, runner, options, context);
}

async function executePlan(
  plan: Plan,
  profile: EnvironmentProfile | undefined,
  runner: RunnerConfig | undefined,
  options: AgentRunOptions,
  context: AgentCommandContext,
): Promise<number> {
  const out = (value: unknown) => context.stdout.write(`${JSON.stringify(value)}\n`);
  if (profile?.setup) {
    const setup = await runSetupScript(profile.setup, plan.cwd, context.env, profile, runner);
    if (options.json) out({ type: "setup_output", exitCode: setup.code, output: `${setup.stdout}${setup.stderr}` });
    else context.stderr.write(`${setup.stdout}${setup.stderr}`);
    if (setup.code !== 0) {
      context.stderr.write(`The environment setup script exited with ${setup.code}.\n`);
      return 1;
    }
  }
  const permission = async (request: AcpPermissionRequest, signal: AbortSignal) => {
    if (options.json) out({ type: "approval_requested", title: request.title, options: request.options });
    else context.stderr.write(`[approval] ${request.title}\n`);
    const answer =
      options.approvals === "ask" && (context.stdin as NodeJS.ReadStream).isTTY
        ? await askOnTerminal(request, { input: context.stdin, output: context.stderr }, signal)
        : denyAnswer(request);
    if (options.json) out({ type: "approval_resolved", answer });
    return answer;
  };
  // The child's own diagnostics; shown only when the session cannot start.
  const childLines: string[] = [];
  let client: AcpSessionClient;
  try {
    client = await AcpSessionClient.open(
      runner ? runnerAcpCommand(runner, context.env, profile) : localAcpCommand(context.env, profile, plan.cwd),
      {
        cwd: plan.cwd,
        mcpServers: plan.mcpServers,
        clientName: "orvlet agent run",
        version: context.version,
        ...(plan.agent && plan.agent !== "default" ? { agentProfile: plan.agent } : {}),
        ...(profile?.permissionProfile ? { permissionProfile: profile.permissionProfile } : {}),
      },
      {
        update: (update) => {
          if (options.json) return out({ type: update.sessionUpdate, ...update, sessionUpdate: undefined });
          if (update.sessionUpdate === "agent_message_chunk") {
            const text = (update.content as { text?: string } | undefined)?.text;
            if (text) context.stdout.write(text);
          } else if (update.sessionUpdate === "tool_call") {
            context.stderr.write(`[tool] ${String(update.title ?? update.toolCallId)}\n`);
          }
        },
        permission,
        stderr: (line) => {
          childLines.push(line);
          if (childLines.length > 20) childLines.shift();
        },
      },
    );
  } catch (error) {
    context.stderr.write(`The session could not start: ${error instanceof Error ? error.message : String(error)}\n`);
    if (childLines.length > 0) context.stderr.write(`${childLines.join("\n")}\n`);
    return 1;
  }
  let exitCode = 0;
  try {
    if (options.json) out({ type: "session", sessionId: client.sessionId, cwd: plan.cwd, ...(runner ? { runner: plan.runner ?? profile?.runner } : {}) });
    for (const step of plan.steps) {
      const mode = step.mode ?? plan.mode;
      if (client.currentModeId !== mode) await client.setMode(mode);
      const stopReason = await client.prompt(step.prompt);
      if (options.json) out({ type: "turn_end", stopReason });
      else context.stdout.write("\n");
      if (stopReason !== "end_turn") {
        context.stderr.write(`The turn ended with ${stopReason}.\n`);
        exitCode = 1;
        break;
      }
    }
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    exitCode = 1;
  } finally {
    await client.close();
  }
  return exitCode;
}
