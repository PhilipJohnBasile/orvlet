/* eslint-disable max-lines -- the orvlet-cli configuration schema needs to keep documentation and provider inheritance together; splitting it up would make the configuration semantics harder to follow. */
import { mcpServerSandboxSchema } from "@orvlet/shared/mcp-sandbox";
import { z } from "zod";
import {
  MCP_MAX_OUTPUT_TOKENS,
  MCP_MAX_STARTUP_GRACE_MS,
  MCP_MAX_TOOL_OUTPUT_LIMITS,
  MCP_MIN_OUTPUT_TOKENS,
  type RuntimeConfigPatch,
} from "@orvlet/contracts";

const stringRecordSchema = z.record(z.string(), z.string());
const positiveNumberSchema = z.number().finite().positive();
const positiveIntegerSchema = z.number().int().positive();
const mcpOutputTokensSchema = z.number().int().min(MCP_MIN_OUTPUT_TOKENS).max(MCP_MAX_OUTPUT_TOKENS);
const modelStreamSchema = z.object({
  idleTimeoutMs: positiveNumberSchema.optional(),
});

const permissionSchema = z.object({
  mode: z.enum(["plan", "build", "edit", "yolo", "auto"]).optional(),
  allowedTools: z.array(z.string()).optional(),
  disallowedTools: z.array(z.string()).optional(),
  autoApproveHighRisk: z.boolean().optional(),
  allowMediumRiskInAuto: z.boolean().optional(),
});

const storageSchema = z.object({
  dir: z.string().min(1).optional(),
  sessionDbPath: z.string().min(1).optional(),
});

const networkSchema = z.object({
  httpProxy: z.string().min(1).optional(),
  noProxy: z.string().min(1).optional(),
  caCertFile: z.string().min(1).optional(),
  timeout: positiveNumberSchema.optional(),
});

const featuresSchema = z.object({
  compact: z.boolean().optional(),
  rewind: z.boolean().optional(),
  subagent: z.boolean().optional(),
  memory: z.boolean().optional(),
  skill: z.boolean().optional(),
  mcp: z.boolean().optional(),
});

const memorySchema = z.object({
  use: z.boolean().optional(),
});

// Subagent nesting, runaway caps and the delegation mode (specs/subagent-delegation-controls.md).
const subagentsSchema = z.object({
  maxDepth: z.number().int().min(1).max(8).optional(),
  maxConcurrent: z.number().int().min(1).max(100_000).optional(),
  maxSpawns: z.number().int().min(1).max(100_000).optional(),
  maxWebSearches: z.number().int().min(1).max(100_000).optional(),
  delegation: z.enum(["off", "on_request", "proactive"]).optional(),
  effort: z.string().regex(/^[a-z][a-z0-9_-]{0,15}$/u).optional(),
});

const mcpServerBaseSchema = {
  // Sets the page and MCP adapter supported protocol selections; if the configuration entry omits this field, strict validation rejects the entire server.
  protocolVersion: z.enum(["auto", "legacy", "2026-07-28"]).optional(),
  enabled: z.boolean().optional(),
  timeoutMs: positiveNumberSchema.optional(),
  // Per-server tool allow and deny lists and startup and tool-call timeouts (specs/mcp-tool-filters-and-timeouts.md).
  enabledTools: z.array(z.string().trim().min(1).max(200)).max(500).optional(),
  disabledTools: z.array(z.string().trim().min(1).max(200)).max(500).optional(),
  startupTimeoutMs: z.number().int().min(100).max(3_600_000).optional(),
  toolTimeoutMs: z.number().int().min(100).max(3_600_000).optional(),
  // Optional servers and output limits (specs/mcp-optional-servers-and-output-limits.md).
  optional: z.boolean().optional(),
  startupGraceMs: z.number().int().min(0).max(MCP_MAX_STARTUP_GRACE_MS).optional(),
  maxOutputTokens: mcpOutputTokensSchema.optional(),
  toolMaxOutputTokens: z
    .record(z.string().min(1), mcpOutputTokensSchema)
    .refine((limits) => Object.keys(limits).length <= MCP_MAX_TOOL_OUTPUT_LIMITS, {
      message: `at most ${MCP_MAX_TOOL_OUTPUT_LIMITS} tool output limits`,
    })
    .optional(),
  // "Expose anyway" for flagged tool definitions (specs/prompt-injection-warnings.md).
  exposeFlaggedTools: z
    .record(z.string().min(1), z.string().regex(/^[0-9a-f]{64}$/))
    .refine((entries) => Object.keys(entries).length <= MCP_MAX_TOOL_OUTPUT_LIMITS, {
      message: `at most ${MCP_MAX_TOOL_OUTPUT_LIMITS} exposed tools`,
    })
    .optional(),
  // Always-loaded tools (specs/mcp-always-loaded-tools.md).
  alwaysLoadTools: z
    .record(z.string().min(1), z.boolean())
    .refine((entries) => Object.keys(entries).length <= MCP_MAX_TOOL_OUTPUT_LIMITS, {
      message: `at most ${MCP_MAX_TOOL_OUTPUT_LIMITS} always-load choices`,
    })
    .optional(),
};

const mcpOAuthSchema = z.union([
  z
    .object({
      type: z.literal("client_credentials"),
      clientId: z.string().min(1),
      clientSecret: z.string().min(1).optional(),
      privateKey: z.union([z.string().min(1), z.record(z.string(), z.unknown())]).optional(),
      algorithm: z.string().min(1).optional(),
      jwtLifetimeSeconds: z.number().int().positive().max(3600).optional(),
      expectedIssuer: z.string().min(1).optional(),
      clientName: z.string().min(1).optional(),
      scope: z.string().optional(),
    })
    .strict()
    .refine(
      (value) =>
        Boolean(value.clientSecret) ||
        (value.privateKey !== undefined && typeof value.algorithm === "string"),
      "client_credentials OAuth requires clientSecret or privateKey with algorithm",
    ),
  z
    .object({
      type: z.literal("authorization_code"),
      clientId: z.string().min(1).optional(),
      clientSecret: z.string().min(1).optional(),
      clientName: z.string().min(1).optional(),
      redirectPath: z.string().min(1).optional(),
      scope: z.string().optional(),
      sendScopeOnRefresh: z.boolean().optional(),
      // specs/mcp-oauth-storage.md, "Sign-in consent".
      signInConsent: z.enum(["ask", "allowed"]).optional(),
      // specs/mcp-oauth-issuer-binding.md: HTTPS URL with a non-root path.
      clientMetadataUrl: z
        .string()
        .refine((value) => {
          try {
            const url = new URL(value);
            return url.protocol === "https:" && url.pathname !== "/";
          } catch {
            return false;
          }
        }, "clientMetadataUrl must be an HTTPS URL with a non-root path")
        .optional(),
    })
    .strict(),
]);

const mcpStdioServerSchema = z
  .object({
    ...mcpServerBaseSchema,
    type: z.literal("stdio"),
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    cwd: z.string().min(1).optional(),
    env: stringRecordSchema.optional(),
    // Per-server command sandbox (specs/mcp-sandbox.md).
    sandbox: mcpServerSandboxSchema.optional(),
  })
  .strict();

const mcpHttpServerSchema = z
  .object({
    ...mcpServerBaseSchema,
    type: z.literal("http"),
    url: z.string().min(1),
    headers: stringRecordSchema.optional(),
    oauth: mcpOAuthSchema.optional(),
  })
  .strict();

const mcpSseServerSchema = z
  .object({
    ...mcpServerBaseSchema,
    type: z.literal("sse"),
    url: z.string().min(1),
    headers: stringRecordSchema.optional(),
    oauth: mcpOAuthSchema.optional(),
  })
  .strict();

const mcpServerSchema = z.preprocess(
  normalizeMcpServerConfigInput,
  z.discriminatedUnion("type", [mcpStdioServerSchema, mcpHttpServerSchema, mcpSseServerSchema]),
);

const mcpSchema = z.object({
  servers: z.record(z.string(), mcpServerSchema).optional(),
});

const pluginOptionValueSchema = z.union([z.string(), z.number(), z.boolean()]);

const pluginMarketplaceSourceSchema = z.discriminatedUnion("source", [
  z
    .object({
      source: z.literal("url"),
      url: z.string().min(1),
      headers: stringRecordSchema.optional(),
    })
    .strict(),
  z
    .object({
      source: z.literal("github"),
      repo: z.string().min(1),
      ref: z.string().min(1).optional(),
      path: z.string().min(1).optional(),
      sparsePaths: z.array(z.string().min(1)).optional(),
    })
    .strict(),
  z
    .object({
      source: z.literal("git"),
      url: z.string().min(1),
      ref: z.string().min(1).optional(),
      path: z.string().min(1).optional(),
      sparsePaths: z.array(z.string().min(1)).optional(),
    })
    .strict(),
  z
    .object({
      source: z.literal("npm"),
      package: z.string().min(1),
    })
    .strict(),
  z
    .object({
      source: z.literal("file"),
      path: z.string().min(1),
    })
    .strict(),
  z
    .object({
      source: z.literal("directory"),
      path: z.string().min(1),
    })
    .strict(),
]);

const pluginsSchema = z.object({
  enabled: z.boolean().optional(),
  dirs: z.array(z.string().min(1)).optional(),
  enabledPlugins: z.record(z.string(), z.boolean()).optional(),
  extraKnownMarketplaces: z
    .record(z.string().min(1), z.object({ source: pluginMarketplaceSourceSchema }).strict())
    .optional(),
  options: z.record(z.string(), z.record(z.string(), pluginOptionValueSchema)).optional(),
  suppressedBuiltins: z.array(z.string().min(1)).optional(),
});

export const LEGACY_CUA_PLUGIN_ID = "orvlet-cua@orvlet-plugins-official";
export const CANONICAL_CUA_PLUGIN_ID = "computer-use@orvlet-plugins-official";

export function canonicalizePluginId(pluginId: string): string {
  return pluginId === LEGACY_CUA_PLUGIN_ID ? CANONICAL_CUA_PLUGIN_ID : pluginId;
}

export function pluginIdAliases(pluginId: string): readonly string[] {
  return canonicalizePluginId(pluginId) === CANONICAL_CUA_PLUGIN_ID
    ? [CANONICAL_CUA_PLUGIN_ID, LEGACY_CUA_PLUGIN_ID]
    : [pluginId];
}

const skillToggleSchema = z.object({
  enable: z.boolean().optional(),
});

// skill / command availability overrides: the key matches the absolute path of the .md file; enable:false disables it
const skillCommandOverrideSchema = z
  .object({
    enable: z.boolean().optional(),
  })
  .passthrough();
const skillCommandOverridesSchema = z.record(z.string(), skillCommandOverrideSchema);
const skillsSchema = z
  .object({
    enabled: z.boolean().optional(),
    includeInstructions: z.boolean().optional(),
    includeBundled: z.boolean().optional(),
    inlineShell: z.boolean().optional(),
    metadataBudget: positiveNumberSchema.optional(),
    roots: z.array(z.string()).optional(),
    loadMode: z.enum(["on_demand", "inline"]).optional(),
    onDemand: z.array(z.string()).optional(),
  })
  .catchall(skillToggleSchema);

const historySchema = z.object({
  persistence: z.enum(["save-all", "none"]).optional(),
  // 0 keeps only the entry-count limit; otherwise the byte cap on stored prompts (row 1935).
  maxBytes: z
    .number()
    .int()
    .refine((value) => value === 0 || (value >= 1024 && value <= 1_073_741_824), {
      message: "history.maxBytes must be 0 or between 1024 and 1073741824",
    })
    .optional(),
});

const loggingSchema = z.object({
  level: z.enum(["debug", "info", "warn", "error"]).optional(),
  format: z.enum(["text", "json"]).optional(),
});

const uiSchema = z.object({
  locale: z.enum(["auto", "en-US", "zh-CN"]).optional(),
  theme: z.enum(["auto", "dark", "light"]).optional(),
});

const toolConcurrencySchema = z.object({
  maxConcurrency: positiveNumberSchema.optional(),
});

const modelAnomalyGuardSchema = z.object({
  toolCallWarningThreshold: positiveIntegerSchema.optional(),
  repeatedToolCallWarningThreshold: positiveIntegerSchema.optional(),
  maxBudgetWarningsPerTurn: z.number().int().nonnegative().optional(),
});

// Hooks schema:
// Ideally, re-export shared/workspace-hook-config, but the two pnpm workspaces have separate physical resolutions.
// Different zod instances (adapters 4.4.3 / shared 4.3.6): the shared schema is inserted into this package's schema.
// This causes dts to reference zod's internal type (TS2742); typeof/ZodType annotations fall into a type cycle.
// This copy is kept as-is (the package's zod) to build and maintain schemas equivalent to those in shared;
// During the transition, the vocabulary should still be shared (discovery/trust all entries go through the shared schema --
// this schema is only responsible for loading and diagnosing profile files). if zod is unified in the future, this copy must be removed and re-exported.
const hookProcessSchema = z
  .object({
    type: z.literal("process"),
    command: z.string().min(1),
    enabled: z.boolean().optional(),
    args: z.array(z.string()).optional(),
    timeoutMs: positiveNumberSchema.optional(),
    statusMessage: z.string().min(1).optional(),
    onFailure: z.enum(["allow", "block"]).optional(),
  })

  .passthrough();

const hookCommandSchema = z
  .object({
    type: z.literal("command"),
    command: z.string().min(1),
    enabled: z.boolean().optional(),
    async: z.boolean().optional(),
    shell: z.union([z.literal(true), z.string().min(1)]).optional(),
    timeout: positiveNumberSchema.optional(),
    timeoutMs: positiveNumberSchema.optional(),
    statusMessage: z.string().min(1).optional(),
    onFailure: z.enum(["allow", "block"]).optional(),
  })
  .passthrough();

const hookMatcherSchema = z
  .object({
    matcher: z.string().min(1).optional(),
    hooks: z.array(z.discriminatedUnion("type", [hookProcessSchema, hookCommandSchema])).min(1),
  })
  .strict();

const hooksSchema = z
  .object({
    enabled: z.boolean().optional(),
    timeoutMs: positiveNumberSchema.optional(),
    maxOutputBytes: positiveNumberSchema.optional(),
    events: z
      .object({
        SessionStart: z.array(hookMatcherSchema).optional(),
        UserPromptSubmit: z.array(hookMatcherSchema).optional(),
        PreToolUse: z.array(hookMatcherSchema).optional(),
        PermissionRequest: z.array(hookMatcherSchema).optional(),
        PostToolUse: z.array(hookMatcherSchema).optional(),
        PostToolUseFailure: z.array(hookMatcherSchema).optional(),
        Stop: z.array(hookMatcherSchema).optional(),
        SubagentStop: z.array(hookMatcherSchema).optional(),
        PreCompact: z.array(hookMatcherSchema).optional(),
        SessionEnd: z.array(hookMatcherSchema).optional(),
        Notification: z.array(hookMatcherSchema).optional(),
        PreModelSwitch: z.array(hookMatcherSchema).optional(),
        PostModelSwitch: z.array(hookMatcherSchema).optional(),
        Interrupt: z.array(hookMatcherSchema).optional(),
        PostCompact: z.array(hookMatcherSchema).optional(),
        CwdChanged: z.array(hookMatcherSchema).optional(),
        FileChanged: z.array(hookMatcherSchema).optional(),
        InstructionsLoaded: z.array(hookMatcherSchema).optional(),
        ConfigChange: z.array(hookMatcherSchema).optional(),
        WorkspaceFolderAdded: z.array(hookMatcherSchema).optional(),
        StopFailure: z.array(hookMatcherSchema).optional(),
        TaskCreated: z.array(hookMatcherSchema).optional(),
        ElicitationResult: z.array(hookMatcherSchema).optional(),
        PermissionDenied: z.array(hookMatcherSchema).optional(),
        AssistantDisplay: z.array(hookMatcherSchema).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const OrvletConfigFileSchema = z
  .object({
    $schema: z.string().optional(),
    modelStream: modelStreamSchema.optional(),
    permission: permissionSchema.optional(),
    storage: storageSchema.optional(),
    network: networkSchema.optional(),
    features: featuresSchema.optional(),
    memory: memorySchema.optional(),
    subagents: subagentsSchema.optional(),
    mcp: mcpSchema.optional(),
    plugins: pluginsSchema.optional(),
    skills: skillsSchema.optional(),
    skill: skillCommandOverridesSchema.optional(),
    command: skillCommandOverridesSchema.optional(),
    logging: loggingSchema.optional(),
    history: historySchema.optional(),
    ui: uiSchema.optional(),
    toolConcurrency: toolConcurrencySchema.optional(),
    modelAnomalyGuard: modelAnomalyGuardSchema.optional(),
    hooks: hooksSchema.optional(),
  })
  .passthrough();

export type OrvletConfigFile = z.infer<typeof OrvletConfigFileSchema>;

// Explicit CLI input has no file-compatibility fallback: a typo must not be dropped.
// Reuse the file validators while making their object-key boundaries strict.
const cliHookMatcherSchema = hookMatcherSchema.extend({
  hooks: z
    .array(z.discriminatedUnion("type", [hookProcessSchema.strict(), hookCommandSchema.strict()]))
    .min(1),
});
const cliHooksSchema = hooksSchema.extend({
  events: z
    .object(
      Object.fromEntries(
        Object.keys(hooksSchema.shape.events.unwrap().shape).map((key) => [
          key,
          z.array(cliHookMatcherSchema).optional(),
        ]),
      ),
    )
    .strict()
    .optional(),
});
const cliConfigSchema = OrvletConfigFileSchema.omit({ $schema: true })
  .extend({
    modelStream: modelStreamSchema.strict().optional(),
    permission: permissionSchema.strict().optional(),
    storage: storageSchema.strict().optional(),
    network: networkSchema.strict().optional(),
    features: featuresSchema.strict().optional(),
    memory: memorySchema.strict().optional(),
    subagents: subagentsSchema.strict().optional(),
    mcp: mcpSchema
      .extend({
        servers: z
          .record(
            z.string(),
            z.discriminatedUnion("type", [
              mcpStdioServerSchema,
              mcpHttpServerSchema,
              mcpSseServerSchema,
            ]),
          )
          .optional(),
      })
      .strict()
      .optional(),
    plugins: pluginsSchema.strict().optional(),
    skills: skillsSchema.strict().optional(),
    skill: z.record(z.string(), skillCommandOverrideSchema.strict()).optional(),
    command: z.record(z.string(), skillCommandOverrideSchema.strict()).optional(),
    logging: loggingSchema.strict().optional(),
    history: historySchema.strict().optional(),
    ui: uiSchema.strict().optional(),
    toolConcurrency: toolConcurrencySchema.strict().optional(),
    modelAnomalyGuard: modelAnomalyGuardSchema.strict().optional(),
    hooks: cliHooksSchema.optional(),
  })
  .strict();

export function parseCliConfigPatch(value: unknown): RuntimeConfigPatch {
  const result = cliConfigSchema.safeParse(value);
  if (!result.success)
    throw new Error("Invalid configuration override: unknown key or invalid value.");
  return parsedConfigFileToRuntimePatch(OrvletConfigFileSchema.parse(result.data));
}

type SkillCommandOverrideMap = Record<string, { enable?: boolean }>;

export type ConfigDiagnosticSeverity = "warning" | "error";
export type ConfigDiagnosticCode =
  | "config_file_invalid"
  | "config_mcp_server_invalid"
  | "config_project_hooks_pending_trust"
  | "config_project_keys_ignored";

export interface ConfigDiagnostic {
  code: ConfigDiagnosticCode;
  filePath?: string;
  message: string;
  path?: string;
  severity: ConfigDiagnosticSeverity;
}

interface ParseConfigFileResult {
  config: RuntimeConfigPatch;
  diagnostics: ConfigDiagnostic[];
}

function normalizeMcpServerConfigInput(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return value;
  }

  const server = { ...(value as Record<string, unknown>) };
  if (!("env" in server) && "environment" in server) {
    // Old configurations and some external imports reference the environment; at runtime only env is consumed.
    // When resolving entries, avoid letting one legacy MCP server break the entire config.
    server.env = server.environment;
  }
  delete server.environment;

  if (typeof server.enable === "boolean" || typeof server.enabled === "boolean") {
    // Historical note at the bottom: the desktop client originally wrote the stop status as enable; the contract field is enabled.
    // The table and mcp-sync now write only enabled; when backfilling existing data, enable is persisted;
    // The CLI does read-only parsing and never writes to disk; it only overrides the case where the user runs the CLI first, before the table window is open.
    // When there is a conflict, it is defined as "stop": the desktop client's enable:false cannot clear the external import's enabled:true,
    // The enabled value will shut down the user server on reload (stopped but still being called).
    // After the storage configuration is completed, this section is accompanied by the following: delete The whole piece can be removed.
    server.enabled = server.enable === false ? false : (server.enabled ?? true);
  }
  delete server.enable;

  // External MCP configs may carry provider-specific timeout fields. Orvlet does not migrate
  // those values, but the strict runtime schema should still accept old imported entries.
  delete server.timeout;
  // Codex-style spellings (specs/mcp-tool-filters-and-timeouts.md): the allow and deny lists and the
  // startup and tool-call timeouts in seconds map onto the runtime fields.
  for (const [from, to] of [["enabled_tools", "enabledTools"], ["disabled_tools", "disabledTools"]] as const) {
    if (!(to in server) && from in server) server[to] = server[from];
    delete server[from];
  }
  for (const [from, to] of [["startup_timeout_sec", "startupTimeoutMs"], ["tool_timeout_sec", "toolTimeoutMs"]] as const) {
    const seconds = server[from];
    if (!(to in server) && typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0) {
      server[to] = Math.round(seconds * 1000);
    }
    delete server[from];
  }

  if (server.type === "remote") {
    // The outside Agent Often set up HTTP MCP Signed as remote; Orvlet The type of protocol is http.
    server.type = "http";
  } else if (typeof server.type !== "string") {
    // app The management puts command The form is considered as default stdio; CLI We need to make the same assumption,
    // Otherwise history app Lack of configuration type It will block the model configuration load.
    if (typeof server.command === "string" && server.command.trim().length > 0) {
      server.type = "stdio";
    } else if (typeof server.url === "string" && server.url.trim().length > 0) {
      server.type = "http";
    }
  }

  if (
    (server.type === "http" || server.type === "sse") &&
    server.headers === undefined &&
    server.http_headers !== undefined
  ) {
    // Legacy MCP configurations used the field name http_headers; the agent runtime only reads headers.
    server.headers = server.http_headers;
  }
  delete server.http_headers;

  return server;
}

export function parseConfigFileToRuntimePatchWithDiagnostics(
  value: unknown,
): ParseConfigFileResult {
  const diagnostics: ConfigDiagnostic[] = [];
  const normalized = normalizeConfigFileInput(value, diagnostics);
  const parsed = OrvletConfigFileSchema.parse(normalized);
  return {
    config: parsedConfigFileToRuntimePatch(parsed),
    diagnostics,
  };
}

function parsedConfigFileToRuntimePatch(parsed: OrvletConfigFile): RuntimeConfigPatch {
  const config: RuntimeConfigPatch = {};
  if (parsed.modelStream) config.modelStream = parsed.modelStream;

  if (parsed.permission) config.permission = parsed.permission;
  if (parsed.storage) config.storage = parsed.storage;
  if (parsed.network) config.network = parsed.network;
  if (parsed.features) config.features = parsed.features;
  if (parsed.memory) config.memory = parsed.memory;
  if (parsed.subagents) config.subagents = parsed.subagents;
  if (parsed.mcp) config.mcp = parsed.mcp;
  if (parsed.plugins) config.plugins = normalizePluginConfig(parsed.plugins);
  const skillsConfig = parseSkillsRuntimeConfig(parsed.skills);
  if (skillsConfig) config.skills = skillsConfig;
  const skillOverrides = mergeSkillCommandOverrides(
    parsed.skill,
    parseSkillOverridesFromPluralSkills(parsed.skills),
  );
  if (skillOverrides) config.skillOverrides = skillOverrides;
  if (parsed.command) config.commandOverrides = parsed.command;
  if (parsed.logging) config.logging = parsed.logging;
  if (parsed.history) config.history = parsed.history;
  if (parsed.ui) config.ui = parsed.ui;
  if (parsed.toolConcurrency) config.toolConcurrency = parsed.toolConcurrency;
  if (parsed.modelAnomalyGuard) config.modelAnomalyGuard = parsed.modelAnomalyGuard;
  if (parsed.hooks) config.hooks = parsed.hooks;

  return config;
}

function normalizePluginConfig(
  plugins: OrvletConfigFile["plugins"],
): NonNullable<RuntimeConfigPatch["plugins"]> {
  if (!plugins) return {};
  const enabledPlugins = plugins.enabledPlugins ? { ...plugins.enabledPlugins } : undefined;
  if (enabledPlugins?.[LEGACY_CUA_PLUGIN_ID] !== undefined) {
    if (enabledPlugins[CANONICAL_CUA_PLUGIN_ID] === undefined) {
      enabledPlugins[CANONICAL_CUA_PLUGIN_ID] = enabledPlugins[LEGACY_CUA_PLUGIN_ID];
    }
    delete enabledPlugins[LEGACY_CUA_PLUGIN_ID];
  }
  const suppressedBuiltins = plugins.suppressedBuiltins
    ? plugins.suppressedBuiltins.reduce<string[]>((ids, id) => {
        const canonicalId = id === LEGACY_CUA_PLUGIN_ID ? CANONICAL_CUA_PLUGIN_ID : id;
        if (canonicalId === CANONICAL_CUA_PLUGIN_ID && ids.includes(CANONICAL_CUA_PLUGIN_ID)) {
          return ids;
        }
        ids.push(canonicalId);
        return ids;
      }, [])
    : undefined;
  const options = plugins.options ? { ...plugins.options } : undefined;
  if (options?.[LEGACY_CUA_PLUGIN_ID] !== undefined) {
    if (options[CANONICAL_CUA_PLUGIN_ID] === undefined) {
      options[CANONICAL_CUA_PLUGIN_ID] = options[LEGACY_CUA_PLUGIN_ID];
    }
    delete options[LEGACY_CUA_PLUGIN_ID];
  }
  return {
    ...plugins,
    ...(enabledPlugins ? { enabledPlugins } : {}),
    ...(suppressedBuiltins ? { suppressedBuiltins } : {}),
    ...(options ? { options } : {}),
  };
}

function normalizeConfigFileInput(value: unknown, diagnostics: ConfigDiagnostic[]): unknown {
  if (!isPlainRecord(value)) return value;

  const root = { ...value };
  const mcp = root.mcp;
  if (!isPlainRecord(mcp)) return root;

  const servers = mcp.servers;
  if (servers === undefined) return root;

  if (!isPlainRecord(servers)) {
    diagnostics.push({
      code: "config_mcp_server_invalid",
      message: "mcp.servers must be a JSON object; ignoring all MCP servers.",
      path: "mcp.servers",
      severity: "warning",
    });
    root.mcp = {
      ...mcp,
      servers: {},
    };
    return root;
  }

  const parsedServers: Record<string, unknown> = {};
  for (const [name, server] of Object.entries(servers)) {
    const parsed = mcpServerSchema.safeParse(server);
    if (parsed.success) {
      parsedServers[name] = parsed.data;
      continue;
    }

    // MCP server Optional tools, individual server Errors should not lead provider/plugin The configuration is lost.
    diagnostics.push({
      code: "config_mcp_server_invalid",
      message: formatMcpServerError(parsed.error),
      path: `mcp.servers.${name}`,
      severity: "warning",
    });
  }

  root.mcp = {
    ...mcp,
    servers: parsedServers,
  };
  return root;
}

function formatMcpServerError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "<server>";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSkillsRuntimeConfig(
  skills: OrvletConfigFile["skills"],
): RuntimeConfigPatch["skills"] | undefined {
  if (!skills) return undefined;
  const next: NonNullable<RuntimeConfigPatch["skills"]> = {};
  if (skills.enabled !== undefined) next.enabled = skills.enabled;
  if (skills.includeInstructions !== undefined) {
    next.includeInstructions = skills.includeInstructions;
  }
  if (skills.includeBundled !== undefined) next.includeBundled = skills.includeBundled;
  if (skills.inlineShell !== undefined) next.inlineShell = skills.inlineShell;
  if (skills.metadataBudget !== undefined) next.metadataBudget = skills.metadataBudget;
  if (skills.roots !== undefined) next.roots = skills.roots;
  if (skills.loadMode !== undefined) next.loadMode = skills.loadMode;
  if (skills.onDemand !== undefined) next.onDemand = skills.onDemand;
  return Object.keys(next).length > 0 ? next : undefined;
}

function parseSkillOverridesFromPluralSkills(
  skills: OrvletConfigFile["skills"],
): SkillCommandOverrideMap | undefined {
  if (!skills) return undefined;
  const overrides: SkillCommandOverrideMap = {};
  for (const [path, value] of Object.entries(skills)) {
    if (!isAbsoluteConfigPath(path) || !isSkillCommandOverrideValue(value)) {
      continue;
    }
    // Set the page at the moment skill Connect to write skills[SKILL.md The absolute path].
    // agent Operating only consumption skillOverrides, So here in the configuration analysis phase unified display, avoiding UI state and agent Really charged the cross.
    overrides[path] = { enable: value.enable };
  }
  return Object.keys(overrides).length > 0 ? overrides : undefined;
}

function mergeSkillCommandOverrides(
  ...overridesList: Array<SkillCommandOverrideMap | undefined>
): SkillCommandOverrideMap | undefined {
  const merged: SkillCommandOverrideMap = {};
  for (const overrides of overridesList) {
    if (!overrides) continue;
    Object.assign(merged, overrides);
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function isSkillCommandOverrideValue(value: unknown): value is { enable?: boolean } {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    ("enable" in value ? typeof (value as { enable?: unknown }).enable === "boolean" : true)
  );
}

function isAbsoluteConfigPath(path: string): boolean {
  return path.startsWith("/") || path.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(path);
}
