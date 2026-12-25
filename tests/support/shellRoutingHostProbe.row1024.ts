// Row 1024 host probe: runs on "a host" (this machine directly, or the same machine reached over a
// real SSH session) and prints one JSON document describing how that host routes a command through
// the user-selected shell, the shell environment policy, the native sandbox and the approval policy.
// It reads the host's own ~/.orvlet/cli/command-sandbox.json (HOME decides which host that is).
// Usage: tsx --tsconfig packages/ui/tsconfig.json tests/support/shellRoutingHostProbe.row1024.ts <workspace> <workspaceIdentity>
import { realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import type { ExecutionRequest } from "@orvlet/contracts";
import { NodeExecutionAdapter } from "../../apps/orvlet-cli/packages/adapters/src/exec/node-execution-adapter.ts";
import { PermissionService } from "../../apps/orvlet-cli/packages/core/src/permission/service.ts";
import { resolveRuntimePermissionCapability } from "../../apps/orvlet-cli/packages/core/src/tool/executor/permission-capability.ts";
import { bashToolEntry } from "../../apps/orvlet-cli/packages/core/src/tool/handlers/bash.ts";

const workspace = realpathSync(process.argv[2]!);
const identity = process.argv[3]!;
const adapter = new NodeExecutionAdapter({
  outputRootDir: `${workspace}/.probe-output`,
  processEnv: { ...process.env, ROW1024_API_TOKEN: "super-secret", ROW1024_PLAIN: "visible" },
});

function request(command: string, env?: ExecutionRequest["env"]): ExecutionRequest {
  return {
    command: { mode: "shell", command, shellProfile: "posix-bash" },
    cwd: workspace,
    timeoutMs: 60_000,
    outputLimit: { maxInlineBytes: 30_000, maxBufferBytes: 30_000, persistOutput: "on_truncate" },
    ...(env ? { env } : {}),
    sandbox: { enabled: true },
  } as ExecutionRequest;
}

const state = await adapter.resolveCommandSandbox({ workspaceRoot: workspace, workspaceIdentity: identity });
const enforcement = {
  mode: state.policy.mode === "full-access" ? "workspace-write" : state.policy.mode,
  network: state.policy.network,
  workspaceRoot: workspace,
};

async function run(command: string, env?: ExecutionRequest["env"]) {
  const base = request(command, env);
  const result = await adapter.run({ ...base, sandbox: { enabled: true, enforcement } } as ExecutionRequest);
  return {
    exitCode: result.exitCode,
    output: `${result.stdout.text}${result.stderr.text}`.split(workspace).join("<ws>").split(userInfo().homedir).join("<account-home>"),
    error: result.error?.message ?? null,
  };
}

const cases: Record<string, { command: string; env?: ExecutionRequest["env"] }> = {
  shellIdentity: {
    command: 'echo "zsh=${ZSH_VERSION:+yes} bash=${BASH_VERSION:+yes} shell=$SHELL sandbox=$ORVLET_COMMAND_SANDBOX"',
  },
  argvExitStderr: {
    command: `set -- 'a b' '$HOME' "it's" '*' ''; printf '<%s>' "$@"; echo; echo to-stderr >&2; pwd; exit 7`,
  },
  envPolicy: {
    command: 'echo "token=[${ROW1024_API_TOKEN-unset}] plain=[${ROW1024_PLAIN-unset}] set=[${ROW1024_SET-unset}]"',
    env: { set: { ROW1024_SET: "a b $HOME" } },
  },
  protectedWrite: { command: `echo x > "${userInfo().homedir}/orvlet-row1024-denied.txt"` },
  workspaceWrite: { command: "echo ok > inside.txt && cat inside.txt" },
  networkOff: { command: "/usr/bin/curl -sS -m 5 http://127.0.0.1:9/ -o /dev/null" },
};
const execution: Record<string, unknown> = {};
for (const [name, c] of Object.entries(cases)) execution[name] = await run(c.command, c.env);

const service = new PermissionService();
function decide(command: string) {
  const input = { command };
  const capability = resolveRuntimePermissionCapability(bashToolEntry, input, {
    workspaceRoot: workspace,
    workingDirectory: workspace,
    commandSandbox: state,
  });
  const result = service.checkPermission({ toolName: "Bash", input, riskLevel: "high", mode: "build" }, capability, null);
  return { decision: result.decision, ruleId: result.ruleId ?? null };
}
const approval: Record<string, unknown> = {};
for (const command of ["npm install left-pad", "echo hello > out.txt", "curl https://example.com", "sudo ls"]) {
  approval[command] = decide(command);
}

await adapter.close?.();
process.stdout.write(
  `ROW1024_PROBE_JSON ${JSON.stringify({
    homeSettingsRead: homedir() !== "",
    policy: state.policy,
    source: state.source,
    enforcement: state.enforcement,
    enforced: state.enforced,
    settingsError: state.settingsError ?? null,
    execution,
    approval,
  })}\n`,
);
