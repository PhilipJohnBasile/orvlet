import {
  normalizeAgentLauncherEndpoint,
  type AgentLauncherProtocol,
  type AgentLauncherTargetId,
  type NormalizedAgentLauncherEndpoint,
} from "@orvlet/shared/agent-launchers";
import type { OrvletAgentKeySummary } from "@orvlet/shared/orvlet-engine-agent-keys";
import type { OrvletEngineApiKeysView } from "@orvlet/shared/orvlet-engine-api-keys";
import { claudeCodeLaunchContext } from "@orvlet/shared/agent-prompt-fit";
import { flintClientLimits, type AgentLauncherModelLimits, type buildAgentLauncherCommand } from "@orvlet/shared/agent-launchers";

export interface AgentLauncherEngineCredential {
  baseUrl: string;
  key: string;
}

export interface AgentLauncherEngineAccess {
  apiKeys(): Promise<OrvletEngineApiKeysView>;
  agentLauncherKeys(): Promise<OrvletAgentKeySummary[]>;
  agentLauncherKeyForLaunch(input: { targetId: AgentLauncherTargetId; model: string; protocol: AgentLauncherProtocol }): Promise<AgentLauncherEngineCredential>;
  agentLauncherKeyForSetup(input: { targetId: AgentLauncherTargetId }): Promise<AgentLauncherEngineCredential>;
  agentLauncherKeyCopy(id: string): Promise<string>;
  agentLauncherKeyRevoke(id: string): Promise<void>;
  /** The Engine's supervisor state; only the loaded model's id and context are read (row 2194). */
  state?(): Promise<{ readonly status?: { readonly model?: { readonly id: string; readonly contextTokens: number } | null } | null }>;
  /** Models on this Mac; `contextTokens` is the longest context the model supports (row 3081). */
  listModels?(): Promise<readonly { readonly id: string; readonly kind?: string; readonly contextTokens?: number | null }[]>;
  /** Loads `model` with `contextTokens` (the Engine's own load path, with its memory lease); row 3081. */
  load?(model: string, contextTokens?: number): Promise<unknown>;
}

export interface AgentLauncherEngineCredentialSelection {
  endpoint: NormalizedAgentLauncherEndpoint;
  key: string;
}

export function createAgentLauncherEngineAccess(
  access: AgentLauncherEngineAccess | undefined,
  isLocalNetworkUrl: (url: string) => boolean,
) {
  function requireEngine(): AgentLauncherEngineAccess {
    if (!access) throw new Error("The built-in Orvlet Engine launcher is available only in this desktop window.");
    return access;
  }

  function engineEndpoint(baseUrl: string, protocol: AgentLauncherProtocol): NormalizedAgentLauncherEndpoint {
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new Error("The Orvlet Engine returned an invalid agent gateway address.");
    }
    if (
      parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || parsed.pathname.replace(/\/+$/, "") !== "/v1" ||
      parsed.username || parsed.password || parsed.search || parsed.hash
    ) {
      throw new Error("The Orvlet Engine agent gateway must use its loopback /v1 address.");
    }
    return normalizeAgentLauncherEndpoint({ baseUrl: parsed.toString(), protocol }, isLocalNetworkUrl);
  }

  async function setupEndpoint(protocol: AgentLauncherProtocol): Promise<NormalizedAgentLauncherEndpoint> {
    const view = await requireEngine().apiKeys();
    if (!view.port.fixed) {
      throw new Error("Set a fixed Engine API-key gateway port in Settings → Local models → Orvlet Engine → API keys before setting up an agent.");
    }
    if (view.gatewayError || (view.gateway && (view.gateway.fallback || view.gateway.port !== view.port.port))) {
      throw new Error("The configured Orvlet Engine API-key gateway port is unavailable. Choose an unused fixed port and try again.");
    }
    return engineEndpoint(`http://127.0.0.1:${view.port.port}/v1`, protocol);
  }

  async function credential(
    input: { targetId: AgentLauncherTargetId; model: string; protocol: AgentLauncherProtocol },
    purpose: "launch" | "setup",
  ): Promise<AgentLauncherEngineCredentialSelection> {
    const engine = requireEngine();
    const result = purpose === "launch"
      ? await engine.agentLauncherKeyForLaunch(input)
      : await engine.agentLauncherKeyForSetup({ targetId: input.targetId });
    if (!result.key) throw new Error("Orvlet could not unlock this agent's Engine key.");
    const endpoint = engineEndpoint(result.baseUrl, input.protocol);
    if (purpose === "setup") {
      const view = await engine.apiKeys();
      if (!view.port.fixed || endpoint.base !== `http://127.0.0.1:${view.port.port}/v1` || view.gatewayError ||
        (view.gateway && (view.gateway.fallback || view.gateway.port !== view.port.port))) {
        throw new Error("The fixed Orvlet Engine API-key gateway changed or is unavailable. Review the setup preview again.");
      }
    }
    return { endpoint, key: result.key };
  }

  function replaceSecret(value: string, secret: string | undefined): string {
    return secret ? value.split(secret).join("[hidden Orvlet agent key]") : value;
  }

  function redactCommand(command: ReturnType<typeof buildAgentLauncherCommand>, secret: string | undefined) {
    if (!secret) return command;
    const env = Object.fromEntries(Object.entries(command.env).map(([name, value]) => [name, replaceSecret(value, secret)]));
    return { ...command, args: command.args.map((value) => replaceSecret(value, secret)), env };
  }

  /**
   * The context and generation limits a client config should carry for `model`: a Flint model that the Engine
   * has loaded follows the Engine's loaded context (row 2194). Anything else, or no readable state, is undefined
   * so the written config stays as it was.
   */
  async function limits(model: string): Promise<AgentLauncherModelLimits | undefined> {
    if (!access?.state || !/flint/iu.test(model)) return undefined;
    const loaded = (await access.state().catch(() => undefined))?.status?.model;
    return loaded && loaded.id === model ? flintClientLimits(loaded.contextTokens) : undefined;
  }

  /**
   * Row 3081: launching Claude Code loads a 128K context when the model supports it and no smaller context is pinned.
   * Another agent, an unreadable catalog or a model that is already loaded with at least that much leaves the Engine
   * as it is. A load that fails is reported in the note and never blocks the launch.
   */
  async function launchContext(input: { targetId: string; model: string; pinnedContext?: number | null }): Promise<{ contextTokens?: number; note?: string }> {
    if (input.targetId !== "claude-code" || !access?.state || !access.listModels || !access.load) return {};
    try {
      const models = await access.listModels();
      const entry = models.find((item) => item.id === input.model);
      const want = claudeCodeLaunchContext({ modelMaxContext: entry?.contextTokens ?? null, pinnedContext: input.pinnedContext ?? null });
      if (!want) return { note: "The model's context is unknown, so the Engine was left as it is." };
      const loaded = (await access.state().catch(() => undefined))?.status?.model;
      if (loaded?.id === input.model && loaded.contextTokens >= want) return { contextTokens: loaded.contextTokens };
      await access.load(input.model, want);
      return { contextTokens: want, note: `Loaded ${input.model} with a ${want.toLocaleString("en-US")}-token context for Claude Code.` };
    } catch (error) {
      return { note: `The Engine could not load a larger context (${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}); it was left as it is.` };
    }
  }

  return { launchContext, requireEngine, setupEndpoint, credential, replaceSecret, redactCommand, limits };
}
