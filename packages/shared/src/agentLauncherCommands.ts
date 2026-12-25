import {
  AGENT_LAUNCHER_CHECK_PROMPT,
  AGENT_LAUNCHER_PLACEHOLDER_KEY,
  AGENT_LAUNCHER_PROVIDER_ID,
  type AgentLauncherTarget,
  type AgentLauncherProtocol,
} from "./agentLauncherCatalog.js";
import { flintOpenCodeModelOptions, harnessIsolationEnv, type HarnessDirectories } from "./agentLauncherHarnessRuntime.js";
import type { NormalizedAgentLauncherEndpoint } from "./agentLauncherEndpoint.js";

export interface AgentLauncherCommand {
  command: string;
  args: string[];
  /** Variables Orvlet sets for this process (added to the agent environment allowlist). */
  env: Record<string, string>;
}

/** Anthropic clients add `/v1/messages` themselves. */
function anthropicBaseUrl(endpoint: NormalizedAgentLauncherEndpoint): string {
  return endpoint.base.replace(/\/v1$/, "");
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

/**
 * Codex settings that keep its requests within what a local Responses server serves: no hosted
 * `web_search` tool, no `namespace` tools for sub-agents, and no reasoning summaries (local models
 * do not produce OpenAI reasoning summaries). Codex 0.175.0 removed the legacy
 * `model_supports_reasoning_summaries` `-c` key while keeping `model_reasoning_summary="none"`.
 */
export const CODEX_LOCAL_MODEL_OVERRIDES: readonly string[] = [
  'web_search="disabled"',
  "features.multi_agent=false",
  'model_reasoning_summary="none"',
];

/** The `-c` overrides that point Codex at the endpoint without touching its files. */
export function codexProviderOverrides(endpoint: NormalizedAgentLauncherEndpoint, model: string, apiKey?: string): string[] {
  const provider = `{name=${tomlString("Local model (Orvlet)")},base_url=${tomlString(endpoint.base)},wire_api="responses"${apiKey ? ',env_key="OPENAI_API_KEY"' : ""}}`;
  return [
    "-c",
    `model_provider=${tomlString(AGENT_LAUNCHER_PROVIDER_ID)}`,
    "-c",
    `model=${tomlString(model)}`,
    "-c",
    `model_providers.${AGENT_LAUNCHER_PROVIDER_ID}=${provider}`,
    ...CODEX_LOCAL_MODEL_OVERRIDES.flatMap((setting) => ["-c", setting]),
  ];
}

/**
 * Session settings (`claude --settings <json>`) that describe the local model to Claude Code. A model
 * id missing from Claude Code's catalog is treated as a current Claude model, so Claude Code 2.1.296
 * sends adaptive `thinking` and `output_config.effort`, which a local Anthropic Messages server cannot
 * honor (the Orvlet Engine refuses both). Mapping it to a catalog model without effort levels makes
 * Claude Code send neither (with `MAX_THINKING_TOKENS=0` it sends `thinking: disabled`). These are
 * flag settings for this session only; no Claude Code file is written.
 */
export function claudeCodeLocalModelSettings(model: string): string {
  return JSON.stringify({ modelPicker: { options: [{ model, behavesAs: "claude-haiku-4-5" }] } });
}

/** Flint's window and the generation budget its clients keep (row 2194). */
export const FLINT_CONTEXT_TOKENS = 262_144;
export const FLINT_GENERATION_BUDGET_TOKENS = 65_536;

export interface AgentLauncherModelLimits {
  readonly context: number;
  readonly output: number;
}

/**
 * Client limits that follow the context the engine serves: the context is what the user chose (at most the
 * 262,144-token window), and the 65,536-token generation budget is kept whole when the window allows it and
 * otherwise halved to leave room for the prompt, so it always stays inside the context.
 */
export function flintClientLimits(engineContextTokens: number = FLINT_CONTEXT_TOKENS): AgentLauncherModelLimits {
  const context = Math.max(512, Math.min(FLINT_CONTEXT_TOKENS, Math.floor(engineContextTokens)));
  const output = Math.min(FLINT_GENERATION_BUDGET_TOKENS, context >= 2 * FLINT_GENERATION_BUDGET_TOKENS ? FLINT_GENERATION_BUDGET_TOKENS : Math.floor(context / 2));
  return { context, output };
}

/** The OpenCode configuration passed in `OPENCODE_CONFIG_CONTENT` and written by Set up. */
export function openCodeProviderEntry(endpoint: NormalizedAgentLauncherEndpoint, model: string, apiKey?: string, limits?: AgentLauncherModelLimits): Record<string, unknown> {
  return {
    npm: "@ai-sdk/openai-compatible",
    name: "Local model (Orvlet)",
    options: { baseURL: endpoint.base, ...(apiKey ? { apiKey } : {}) },
    models: { [model]: { name: model, ...(limits ? { limit: { context: limits.context, output: limits.output } } : {}) } },
  };
}

export function piApiName(protocol: AgentLauncherProtocol): string {
  switch (protocol) {
    case "openai-responses":
      return "openai-responses";
    case "anthropic-messages":
      return "anthropic-messages";
    default:
      return "openai-completions";
  }
}

export function piProviderEntry(endpoint: NormalizedAgentLauncherEndpoint, model: string, apiKey?: string, limits?: AgentLauncherModelLimits): Record<string, unknown> {
  return {
    baseUrl: endpoint.protocol === "anthropic-messages" ? anthropicBaseUrl(endpoint) : endpoint.base,
    api: piApiName(endpoint.protocol),
    apiKey: apiKey ?? AGENT_LAUNCHER_PLACEHOLDER_KEY,
    models: [{ id: model, ...(limits ? { contextWindow: limits.context, maxTokens: limits.output } : {}) }],
  };
}

export function hermesProviderEntry(endpoint: NormalizedAgentLauncherEndpoint, apiKey?: string): Record<string, unknown> {
  return { base_url: endpoint.base, ...(apiKey ? { api_key: apiKey } : {}) };
}

/**
 * Goose's declarative custom-provider file (one provider per JSON file). Goose posts to the full
 * `chat/completions` URL, so `base_url` carries it. `requires_auth` stays false: there is no
 * literal key field in the format, so an Engine agent key travels as an `Authorization` request
 * header instead (verified against the installed `goose` CLI, specs/agent-launchers.md).
 */
export function gooseProviderEntry(endpoint: NormalizedAgentLauncherEndpoint, model: string, apiKey?: string, limits?: AgentLauncherModelLimits): Record<string, unknown> {
  return {
    name: AGENT_LAUNCHER_PROVIDER_ID,
    engine: "openai",
    display_name: "Local model (Orvlet)",
    description: "Local model set up by Orvlet",
    api_key_env: "",
    base_url: `${endpoint.base}/chat/completions`,
    models: [{ name: model, ...(limits ? { context_limit: limits.context } : {}) }],
    supports_streaming: true,
    requires_auth: false,
    ...(apiKey ? { headers: { Authorization: `Bearer ${apiKey}` } } : {}),
  };
}

/**
 * argv and environment for an interactive launch (`mode: "launch"`) or a one-shot check. Codex
 * always receives `-c` overrides, which take precedence over its files, so a launch works whether
 * or not it was set up. Callers check `launchNeedsSetup` and the protocol first.
 */
export function buildAgentLauncherCommand(params: {
  target: AgentLauncherTarget;
  endpoint: NormalizedAgentLauncherEndpoint;
  model: string;
  mode: "launch" | "check";
  prompt?: string;
  /** Only for Orvlet Engine; never expose the returned command environment to the renderer. */
  apiKey?: string;
  /** Orvlet-owned harness folders (rows 2274/2276): isolates Pi and OpenCode from the user's own settings. */
  harnessDirs?: HarnessDirectories;
  /** Local Flint request limit (row 2278); applied with the harness folders. */
  maxTokens?: number;
  /** A file holding the tool-schema guidance note OpenCode loads as an instruction (row 2280). */
  guidancePath?: string;
}): AgentLauncherCommand {
  const { target, endpoint, model, mode, apiKey, harnessDirs, maxTokens, guidancePath } = params;
  const prompt = params.prompt ?? AGENT_LAUNCHER_CHECK_PROMPT;
  const check = mode === "check";
  switch (target.id) {
    case "claude-code": {
      const env = {
        ANTHROPIC_BASE_URL: anthropicBaseUrl(endpoint),
        ANTHROPIC_AUTH_TOKEN: apiKey ?? AGENT_LAUNCHER_PLACEHOLDER_KEY,
        ANTHROPIC_MODEL: model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        // Row 3376 (oMLX #5409): no attribution header on local requests, and auto mode's
        // permission classifier runs against this local endpoint instead of a Claude server.
        CLAUDE_CODE_ATTRIBUTION_HEADER: "0",
        CLAUDE_CODE_AUTO_MODE_SERVER: "0",
        // Local models do not think through Anthropic's thinking parameter (row 470).
        MAX_THINKING_TOKENS: "0",
      };
      const selection = ["--model", model, "--settings", claudeCodeLocalModelSettings(model)];
      return { command: target.command, args: check ? ["-p", prompt, ...selection] : selection, env };
    }
    case "codex": {
      const selection = codexProviderOverrides(endpoint, model, apiKey);
      return {
        command: target.command,
        args: check ? ["exec", "--skip-git-repo-check", ...selection, prompt] : selection,
        env: apiKey ? { OPENAI_API_KEY: apiKey } : {},
      };
    }
    case "opencode": {
      const entry = openCodeProviderEntry(endpoint, model, apiKey);
      if (maxTokens !== undefined) entry.models = { [model]: { name: model, ...flintOpenCodeModelOptions(maxTokens) } };
      const content = JSON.stringify({
        provider: { [AGENT_LAUNCHER_PROVIDER_ID]: entry },
        ...(guidancePath ? { instructions: [guidancePath] } : {}),
      });
      const modelRef = `${AGENT_LAUNCHER_PROVIDER_ID}/${model}`;
      return {
        command: target.command,
        // Check runs standalone: its private server never contends for the well-known port of the
        // user's own OpenCode background service (specs/agent-launchers.md, "Check").
        args: check ? ["run", "--standalone", "--model", modelRef, prompt] : ["--model", modelRef],
        env: { OPENCODE_CONFIG_CONTENT: content, OPENCODE_DISABLE_AUTOUPDATE: "1", ...(harnessDirs ? harnessIsolationEnv("opencode", harnessDirs) : {}) },
      };
    }
    case "pi": {
      const selection = ["--provider", AGENT_LAUNCHER_PROVIDER_ID, "--model", model];
      return { command: target.command, args: check ? ["-p", ...selection, prompt] : selection, env: { PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", ...(harnessDirs ? harnessIsolationEnv("pi", harnessDirs) : {}) } };
    }
    case "hermes": {
      const selection = ["--provider", AGENT_LAUNCHER_PROVIDER_ID, "--model", model];
      // Hermes 0.22 treats a providers.<id> entry alone as "not configured" and stops before any request; a key in the
      // environment of this process only (no user config is touched) lets it reach the entry's base_url.
      return {
        command: target.command,
        args: check ? ["-z", prompt, ...selection] : ["chat", ...selection],
        env: { OPENAI_API_KEY: apiKey ?? AGENT_LAUNCHER_PLACEHOLDER_KEY },
      };
    }
    case "goose": {
      const env = {
        GOOSE_PROVIDER: "openai",
        GOOSE_MODEL: model,
        OPENAI_HOST: endpoint.origin,
        OPENAI_BASE_PATH: `${endpoint.path.replace(/^\//, "")}/chat/completions`.replace(/^\//, ""),
        OPENAI_API_KEY: apiKey ?? AGENT_LAUNCHER_PLACEHOLDER_KEY,
        GOOSE_DISABLE_TELEMETRY: "1",
      };
      return { command: target.command, args: check ? ["run", "-t", prompt] : ["session"], env };
    }
    case "aider": {
      const base = ["--model", `openai/${model}`, "--analytics-disable", "--no-check-update"];
      return {
        command: target.command,
        args: check ? ["--message", prompt, "--yes-always", "--no-git", "--no-auto-commits", ...base] : base,
        env: { OPENAI_API_BASE: endpoint.base, OPENAI_API_KEY: apiKey ?? AGENT_LAUNCHER_PLACEHOLDER_KEY },
      };
    }
    case "open-webui":
      return {
        command: target.command,
        args: ["serve", "--host", "127.0.0.1", "--port", "8080"],
        env: {
          OPENAI_API_BASE_URL: endpoint.base,
          OPENAI_API_KEY: apiKey ?? AGENT_LAUNCHER_PLACEHOLDER_KEY,
          ENABLE_OLLAMA_API: "false",
          DO_NOT_TRACK: "true",
          SCARF_NO_ANALYTICS: "true",
          ANONYMIZED_TELEMETRY: "false",
        },
      };
  }
}

/** Quotes one argv element for display only (never executed through a shell). */
export function quoteLauncherArg(value: string): string {
  return /^[A-Za-z0-9_./:=@%+,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

export function displayLauncherCommand(command: AgentLauncherCommand): string {
  const env = Object.entries(command.env).map(([key, value]) => `${key}=${quoteLauncherArg(value)}`);
  return [...env, quoteLauncherArg(command.command), ...command.args.map(quoteLauncherArg)].join(" ");
}
