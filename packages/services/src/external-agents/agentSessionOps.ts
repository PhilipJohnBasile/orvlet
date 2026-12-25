// The Host's sign-in and native-session methods of IExternalAgentService (rows 3097 and 3101), split from externalAgentService.ts for size.
import { randomUUID } from "node:crypto";
import { buildExternalAgentEnv } from "@orvlet/shared/external-agents";
import type { ExternalAgentLookupEnv, ResolvedExternalAgent } from "@orvlet/shared/external-agents-node";
import { createAgentSignInManager } from "./agentSignIn.js";
import { createNativeImportRegistry, listNativeAgentSessions } from "./agentSessionList.js";
import type { TerminalProgramLaunch } from "../terminal/terminal.js";
import type { IExternalAgentService } from "./externalAgents.js";

export type AgentSessionOps = Pick<IExternalAgentService, "prepareSignInTerminal" | "listAgentSessions" | "recordAgentSessionImport" | "startAgentSignIn" | "authenticateAgent" | "getAgentSignInState" | "cancelAgentSignIn" | "signOutAgentSession" | "closeAgentSignIn">;

export function createAgentSessionOps(deps: {
  resolveInstalled: (id: string) => Promise<ResolvedExternalAgent>;
  env: () => ExternalAgentLookupEnv;
  importsPath: () => string;
  /** Sensitive values stored for one custom agent's names (row 3104); never logged or listed. */
  readSensitive?: (id: string, names: readonly string[]) => Promise<Record<string, string>>;
}): AgentSessionOps & { takeSignInLaunch(launchId: string): TerminalProgramLaunch | null } {
  const { resolveInstalled, env } = deps;
  const signIns = createAgentSignInManager();
  const importRegistry = createNativeImportRegistry(deps.importsPath);
  const terminalLaunches = new Map<string, { launch: TerminalProgramLaunch; timer: NodeJS.Timeout }>();

  /** The same environment a task's process gets: allowed names, the instance home, plain values and stored sensitive values. */
  const agentEnv = async (resolved: ResolvedExternalAgent): Promise<Record<string, string>> => {
    const sensitive = (await deps.readSensitive?.(resolved.entry.id, resolved.entry.sensitiveEnv ?? [])) ?? {};
    return {
      ...buildExternalAgentEnv(env(), resolved.entry.env, resolved.entry.environment),
      ...resolved.entry.envValues,
      ...sensitive,
    };
  };
  return {
    async prepareSignInTerminal({ id, sessionId, methodId, cwd }) {
      const command = signIns.terminalCommand(sessionId, methodId);
      const launchId = randomUUID();
      const launch: TerminalProgramLaunch = {
        file: command.file,
        args: command.args,
        cwd,
        env: command.env,
        label: command.title,
        agentId: id,
        onStarted: () => undefined,
        onExit: () => undefined,
      };
      const timer = setTimeout(() => terminalLaunches.delete(launchId), 5 * 60_000);
      timer.unref?.();
      terminalLaunches.set(launchId, { launch, timer });
      return { launchId, title: command.title, cwd, commandLine: [command.file, ...command.args].join(" ") };
    },
    takeSignInLaunch(launchId) {
      const pending = terminalLaunches.get(launchId);
      if (!pending) return null;
      terminalLaunches.delete(launchId);
      clearTimeout(pending.timer);
      return pending.launch;
    },
    async listAgentSessions({ id, workspacePath }) {
      const resolved = await resolveInstalled(id);
      if (resolved.protocol !== "acp" && resolved.protocol !== "cursor-local") throw new Error(`${resolved.entry.title} does not use the Agent Client Protocol, so it has no session list Orvlet can read.`);
      const sessions = await listNativeAgentSessions(
        { title: resolved.entry.title, command: resolved.executablePath, args: resolved.args, env: await agentEnv(resolved) },
        workspacePath,
      );
      return Promise.all(sessions.map(async (session) => {
        const importedTaskId = await importRegistry.find(id, session.sessionId, workspacePath);
        return importedTaskId ? { ...session, importedTaskId } : session;
      }));
    },
    async recordAgentSessionImport({ id, nativeSessionId, workspacePath, taskId }) {
      await importRegistry.record({ agentId: id, nativeSessionId, workspacePath, taskId }, Date.now());
    },
    async startAgentSignIn({ id }) {
      const resolved = await resolveInstalled(id);
      if (resolved.protocol !== "acp" && resolved.protocol !== "cursor-local") throw new Error(`${resolved.entry.title} does not use the Agent Client Protocol, so it has no sign-in Orvlet can drive. Sign in with its own tool.`);
      return signIns.open({
        title: resolved.entry.title,
        command: resolved.executablePath,
        args: resolved.args,
        env: await agentEnv(resolved),
      });
    },
    async authenticateAgent({ sessionId, methodId }) {
      return signIns.authenticate(sessionId, methodId);
    },
    async getAgentSignInState({ sessionId }) {
      return signIns.state(sessionId);
    },
    async cancelAgentSignIn({ sessionId }) {
      return signIns.cancel(sessionId);
    },
    async signOutAgentSession({ sessionId }) {
      return signIns.signOut(sessionId);
    },
    async closeAgentSignIn({ sessionId }) {
      signIns.close(sessionId);
    }
  };
}
