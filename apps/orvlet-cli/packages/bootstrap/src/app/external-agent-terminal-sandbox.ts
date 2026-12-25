// The task's command sandbox for an external agent's client terminals (row 3099, specs/external-agents.md "Client terminals"): the same
// resolution and wrapper the agent's Bash tool and `_orvlet/command/*` use. A Full access workspace (the default) runs the command as it
// is; a sandboxed mode confines it; a mode this system cannot enforce, or unusable settings, refuse the command (nothing is run).
import { createCommandSandboxPort } from "../acp/client-protocol/command-sandbox-port.js";

export function createExternalAgentTerminalSandbox(env: NodeJS.ProcessEnv, workspaceRoot: string) {
  const port = createCommandSandboxPort({ env });
  return async (input: { command: string; args: string[]; cwd: string }): Promise<{ command: string; args: string[]; env?: Record<string, string>; release?: () => void }> => {
    const prepared = await port.prepare({ command: { file: input.command, args: input.args }, cwd: input.cwd, workspaceRoot, env });
    return {
      command: prepared.file,
      args: [...prepared.args],
      ...(prepared.setEnv && Object.keys(prepared.setEnv).length > 0 ? { env: prepared.setEnv } : {}),
      ...(prepared.release ? { release: prepared.release } : {}),
    };
  };
}
