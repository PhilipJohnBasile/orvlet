/**
 * External coding agents (specs/external-agents.md): the built-in catalog, the custom-entry file
 * schema and the pure rules shared by the Host (catalog listing, Settings) and the agent runtime
 * (resolving an agent id to a command on its own machine). No Node imports.
 */
/* eslint-disable max-lines -- The external-agent catalog, integration/instance helpers and environment policy form one contract; splitting them would let the catalog and its resolution rules drift. */
import { gatedSshAuthSock } from "./sshTouchIdAgent.js";
import { z } from "zod";
import { validateAguiEndpoint } from "./ag-ui/aguiEndpoint.js";
import {
  openCodeServerSettingsSchema,
  type OpenCodeServerSettings,
  type OpenCodeServerStatus,
} from "./opencode-server.js";
import type { CursorLocalStatus } from "./cursor-local.js";

/** The built-in agent. Never an external agent id. */
export const ORVLET_BUILT_IN_AGENT_ID = "orvlet";

export const EXTERNAL_AGENT_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u;
export const EXTERNAL_AGENT_MAX_ARGS = 32;
export const EXTERNAL_AGENT_MAX_ENV_NAMES = 32;
export const EXTERNAL_AGENTS_CONFIG_FILE_NAME = "external-agents.json";
export const EXTERNAL_AGENT_AUTO_COMPACT_MIN_TOKENS = 100_000;
export const EXTERNAL_AGENT_AUTO_COMPACT_MAX_TOKENS = 1_000_000;
export const EXTERNAL_AGENT_PROMPT_CACHE_LIFETIME_MS = 5 * 60_000;
export const EXTERNAL_AGENT_IDLE_COMPACTION_MODES = [
  "when-you-return",
  "before-cache-expires",
  "never",
] as const;
export type ExternalAgentIdleCompactionMode = (typeof EXTERNAL_AGENT_IDLE_COMPACTION_MODES)[number];
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;

/**
 * How Orvlet talks to a command (specs/external-agents.md, "Providers and protocols"). `acp` is the
 * Agent Client Protocol and the default; the others are an agent's own supported protocol, used when
 * no ACP command exists. The runtime chooses its adapter from this field, never from an agent id.
 */
export type ExternalAgentProtocol =
  | "acp"
  | "codex-app-server"
  | "claude-stream-json"
  | "pi-rpc"
  | "muse-msp"
  | "cursor-local";

export interface ExternalAgentCommandCandidate {
  readonly command: string;
  readonly args: readonly string[];
  /** Default `acp`. */
  readonly protocol?: ExternalAgentProtocol;
}

export interface ExternalAgentCatalogEntry {
  readonly id: string;
  readonly title: string;
  readonly candidates: readonly ExternalAgentCommandCandidate[];
  /** Plain text the user can copy; never run by Orvlet. */
  readonly installHint: string;
  /** Environment variable names passed through when set (never values). */
  readonly env: readonly string[];
  /** Plain text telling the user how to sign in with the agent's own tool; Orvlet never signs in for it. */
  readonly loginHint?: string;
  /** Arguments of the tool's own update command, run only after the user confirms (row 3116). */
  readonly updateArgs?: readonly string[];
  /** Arguments of the tool's own sign-out command (it forgets its own credentials), run only after the user confirms (rows 3108, 3109, 3113). */
  readonly signOutArgs?: readonly string[];
  /** Custom entries: values set for this agent only, and whether it is turned off. */
  readonly envValues?: Readonly<Record<string, string>>;
  /** Custom entries: names of values kept in the credential store (row 3104). */
  readonly sensitiveEnv?: readonly string[];
  readonly disabled?: boolean;
  /** Custom entries: the entry's own accent colour (row 3104). */
  readonly accent?: string;
  readonly source: "builtIn" | "custom";
  /** AG-UI agents (specs/ag-ui-agents.md): a loopback URL instead of a command; `candidates` is empty. */
  readonly endpoint?: string;
  readonly registry?: NonNullable<CustomExternalAgent["registry"]>;
  /** The integration this entry configures; absent means the entry is its own default instance. */
  readonly integration?: string;
  /** Variables that choose this integration's account or config home (specs/multi-ai-chat.md). */
  readonly accountEnv?: readonly string[];
  /** An instance's own values, set after the allow-listed environment. Never credentials. */
  readonly environment?: Readonly<Record<string, string>>;
  /** A Codex instance's shared home; its `environment.CODEX_HOME` is the shadow home (row 3067). */
  readonly sharedHome?: string;
  readonly compactionSettings?: ExternalAgentCompactionSettings;
}

export const externalAgentCompactionSettingsSchema = z.object({
  autoCompactAfter: z
    .number()
    .int()
    .min(EXTERNAL_AGENT_AUTO_COMPACT_MIN_TOKENS)
    .max(EXTERNAL_AGENT_AUTO_COMPACT_MAX_TOKENS)
    .optional(),
  idleCompactionMode: z.enum(EXTERNAL_AGENT_IDLE_COMPACTION_MODES).optional(),
}).passthrough();
export type ExternalAgentCompactionSettings = z.infer<typeof externalAgentCompactionSettingsSchema>;

export const BUILT_IN_EXTERNAL_AGENTS: readonly ExternalAgentCatalogEntry[] = [
  {
    id: "claude-code",
    title: "Claude Code",
    candidates: [
      { command: "claude-agent-acp", args: [] },
      { command: "claude-code-acp", args: [] },
      // No ACP adapter: drive the installed Claude Code tool through its own streaming protocol.
      { command: "claude", args: [], protocol: "claude-stream-json" },
    ],
    installHint: "Install Claude Code (claude.com/claude-code) or npm install -g @agentclientprotocol/claude-agent-acp",
    loginHint: "Run `claude` once in a terminal and sign in; Orvlet never reads its credentials.",
    env: [],
    updateArgs: ["update"],
    accountEnv: ["CLAUDE_CONFIG_DIR"],
    signOutArgs: ["auth", "logout"],
    source: "builtIn",
  },
  {
    id: "codex",
    title: "Codex",
    candidates: [
      { command: "codex-acp", args: [] },
      // No ACP adapter: drive the installed Codex tool through `codex app-server`.
      { command: "codex", args: ["app-server", "--listen", "stdio://"], protocol: "codex-app-server" },
    ],
    installHint: "Install Codex (npm install -g @openai/codex) or npm install -g @agentclientprotocol/codex-acp",
    loginHint: "Run `codex login` in a terminal; Orvlet never reads its credentials.",
    env: [],
    updateArgs: ["update"],
    accountEnv: ["CODEX_HOME"],
    signOutArgs: ["logout"],
    source: "builtIn",
  },
  {
    id: "gemini",
    title: "Gemini CLI",
    candidates: [{ command: "gemini", args: ["--experimental-acp"] }],
    installHint: "npm install -g @google/gemini-cli",
    env: [],
    source: "builtIn",
  },
  {
    id: "goose",
    title: "Goose",
    candidates: [{ command: "goose", args: ["acp"] }],
    installHint: "See block.github.io/goose for installation",
    env: [],
    source: "builtIn",
  },
  {
    id: "opencode",
    title: "OpenCode",
    candidates: [{ command: "opencode", args: ["acp"] }],
    installHint: "npm install -g opencode-ai",
    env: [],
    updateArgs: ["upgrade"],
    source: "builtIn",
  },
  {
    id: "antigravity",
    title: "Antigravity",
    candidates: [{ command: "agy", args: ["acp"] }],
    installHint: "Install Antigravity from the official ACP Registry or antigravity.google",
    loginHint: "Sign in through the agent (Log in with Google); Orvlet stores no Google credential.",
    env: [],
    updateArgs: ["update"],
    source: "builtIn",
  },
  {
    id: "cursor",
    title: "Cursor",
    candidates: [
      { command: "cursor-agent", args: ["acp"], protocol: "cursor-local" },
      { command: "cursor", args: ["agent", "acp"], protocol: "cursor-local" },
    ],
    installHint: "Install Cursor's command line agent (cursor.com/cli)",
    loginHint: "Run `cursor-agent login` in a terminal, or save a Cursor API key in Settings → Coding agents → Cursor.",
    env: ["CURSOR_API_KEY"],
    updateArgs: ["update"],
    signOutArgs: ["logout"],
    source: "builtIn",
  },
  {
    id: "grok",
    title: "Grok Build",
    candidates: [{ command: "grok", args: ["agent", "stdio"] }],
    installHint: "Install Grok Build (x.ai/cli)",
    loginHint: "Run `grok login` in a terminal.",
    env: [],
    updateArgs: ["update"],
    signOutArgs: ["logout"],
    source: "builtIn",
  },
  {
    id: "kiro",
    title: "Kiro",
    candidates: [{ command: "kiro-cli", args: ["acp", "--agent-engine=v3"] }],
    installHint: "curl -fsSL https://cli.kiro.dev/install | bash",
    loginHint: "Run `kiro-cli login` in a terminal.",
    env: [],
    source: "builtIn",
  },
  {
    id: "fx",
    title: "fx",
    candidates: [{ command: "fx", args: ["acp"] }],
    installHint: "curl -fsSL https://fx.sh/setup.sh | bash",
    loginHint: "Run `fx login` in a terminal.",
    env: [],
    source: "builtIn",
  },
  {
    id: "muse",
    title: "Muse Code",
    candidates: [{ command: "muse", args: ["serve"], protocol: "muse-msp" }],
    installHint: "Install Muse Code (dev.meta.ai/docs/muse-code)",
    loginHint: "Run `muse login` in a terminal; set META_API_KEY on the entry to override it.",
    env: ["META_API_KEY"],
    signOutArgs: ["logout"],
    source: "builtIn",
  },
  {
    id: "pi",
    title: "Pi",
    candidates: [{ command: "pi", args: [], protocol: "pi-rpc" }],
    installHint: "Install Pi (npm install -g @earendil-works/pi-coding-agent)",
    loginHint: "Configure a provider with `pi` in a terminal; Orvlet never reads its credentials.",
    env: [],
    updateArgs: ["update", "--self"],
    source: "builtIn",
  },
  {
    id: "orvlet-acp",
    title: "Orvlet (ACP)",
    candidates: [{ command: "orvlet", args: ["acp"] }],
    installHint: "Install the Orvlet command line tool",
    env: [],
    source: "builtIn",
  },
];

/** Stored values are settings such as a config folder; a credential stays in the environment. */
const SECRET_ENV_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|AUTH)/iu;
/** Separates accounts for an integration that declares no account variable of its own. */
const GENERIC_ACCOUNT_ENV = ["HOME", "XDG_CONFIG_HOME"] as const;

const RESERVED_IDS = new Set([ORVLET_BUILT_IN_AGENT_ID, ...BUILT_IN_EXTERNAL_AGENTS.map((agent) => agent.id)]);

export const externalAgentIdSchema = z.string().regex(EXTERNAL_AGENT_ID_PATTERN, {
  message: "Use 1-40 lowercase letters, digits or hyphens (not at the start or end).",
});

const externalAgentCompactionSettingsMapSchema = z.record(
  externalAgentIdSchema,
  externalAgentCompactionSettingsSchema,
);

/** The optional top-level `opencodeServers` map of external-agents.json (row 3114). */
const openCodeServersSchema = z.record(externalAgentIdSchema, openCodeServerSettingsSchema);

/** Reads the optional `opencodeServers` map; an invalid entry is dropped, never rewritten. */
export function parseOpenCodeServers(raw: unknown): Record<string, OpenCodeServerSettings> {
  const parsed = openCodeServersSchema.safeParse(raw);
  if (!parsed.success) return {};
  return { ...parsed.data };
}

export const customExternalAgentSchema = z
  .object({
    id: externalAgentIdSchema,
    title: z.string().trim().min(1).max(80),
    command: z.string().trim().min(1).max(4096).optional(),
    aguiUrl: z.string().trim().min(1).max(2048).optional(),
    /**
     * Environment values set for this agent only (row 3104), passed to its process and nowhere else. Secret
     * values never belong here: this file is plain text.
     */
    envValues: z
      .record(z.string().regex(ENV_NAME_PATTERN, { message: "Not an environment variable name." }), z.string().max(4096))
      .refine((value) => Object.keys(value).length <= EXTERNAL_AGENT_MAX_ENV_NAMES, { message: "Too many environment values." })
      .optional(),
    /**
     * Names of environment variables whose VALUE is sensitive (row 3104): the value lives in the Host's credential store, never in this
     * file, and is passed only to this agent's process.
     */
    sensitiveEnv: z
      .array(z.string().regex(ENV_NAME_PATTERN, { message: "Not an environment variable name." }))
      .max(EXTERNAL_AGENT_MAX_ENV_NAMES)
      .optional(),
    /**
     * How this command is spoken to (default `acp`). A second instance of an installed tool that has no ACP
     * adapter sets it, for example `claude-stream-json` with its own CLAUDE_CONFIG_DIR (row 3066).
     */
    protocol: z.enum(["acp", "codex-app-server", "claude-stream-json", "pi-rpc", "muse-msp", "cursor-local"]).optional(),
    /** Turned off without deleting: it cannot start, its task history stays (row 3104). */
    disabled: z.boolean().optional(),
    /** The entry's own accent colour, shown in the agent list and menu (row 3104). */
    accent: z.string().regex(/^#[0-9A-Fa-f]{6}$/u, { message: "Use #rrggbb." }).optional(),
    /** Set when the entry was installed from the ACP Registry (specs/external-agents.md, row 3093). */
    registry: z
      .object({
        id: z.string().max(200),
        version: z.string().max(100),
        source: z.string().max(2048),
        license: z.string().max(200).optional(),
        managedDir: z.string().max(4096).optional(),
      })
      .optional(),
    args: z.array(z.string().max(4096)).max(EXTERNAL_AGENT_MAX_ARGS).default([]),
    env: z
      .array(z.string().regex(ENV_NAME_PATTERN, { message: "Not an environment variable name." }))
      .max(EXTERNAL_AGENT_MAX_ENV_NAMES)
      .default([]),
    /** This entry is a named instance of that integration (specs/multi-ai-chat.md). */
    instanceOf: externalAgentIdSchema.optional(),
    environment: z
      .record(
        z.string().regex(ENV_NAME_PATTERN, { message: "Not an environment variable name." }),
        // An empty value means the integration's default home (CLAUDE_CONFIG_DIR / CODEX_HOME unset).
        z.string().max(4096),
      )
      .optional(),
    /**
     * Codex only: the CODEX_HOME that several instances share (their threads, config and history). The
     * instance's own `environment.CODEX_HOME` is then its shadow home, which holds only that account's
     * auth.json (specs/multi-ai-chat.md, "Shared and shadow homes").
     */
    sharedHome: z.string().trim().min(1).max(4096).optional(),
  })
  .passthrough()
  .refine((entry) => !RESERVED_IDS.has(entry.id), {
    message: "This id is used by a built-in agent.",
    path: ["id"],
  })
  .refine(
    (entry) =>
      entry.instanceOf === undefined
        ? (entry.command === undefined) !== (entry.aguiUrl === undefined)
        : entry.command === undefined && entry.aguiUrl === undefined,
    {
      message: "Give either a command or an AG-UI endpoint, not both. An instance takes neither.",
      path: ["command"],
    },
  )
  .refine((entry) => !Object.keys(entry.environment ?? {}).some((name) => SECRET_ENV_NAME.test(name)), {
    message: "Credentials cannot be stored here. Name the variable in env instead.",
    path: ["environment"],
  })
  .superRefine((entry, context) => {
    if (entry.aguiUrl === undefined) return;
    const check = validateAguiEndpoint(entry.aguiUrl);
    if (!check.ok) context.addIssue({ code: "custom", message: check.message, path: ["aguiUrl"] });
  });
export type CustomExternalAgent = z.infer<typeof customExternalAgentSchema>;

export const externalAgentsConfigSchema = z
  .object({
    version: z.literal(1),
    agents: z.array(z.unknown()).max(64).default([]),
    compactionSettings: externalAgentCompactionSettingsMapSchema.optional(),
  })
  .passthrough();

export interface ParsedExternalAgentsConfig {
  readonly agents: CustomExternalAgent[];
  readonly compactionSettings: Record<string, ExternalAgentCompactionSettings>;
  /** Built-in agent ids the user turned off in Settings (row 3108); their task history stays. */
  readonly disabledBuiltIns: string[];
  /** Entries that were skipped, with the reason, for Settings. */
  readonly skipped: Array<{ index: number; message: string }>;
}

const disabledBuiltInsSchema = z.array(externalAgentIdSchema).max(64).default([]);

/** Reads the optional top-level `disabledBuiltIns` list; only real built-in ids are kept, in catalog order. */
export function parseExternalAgentDisabledBuiltIns(raw: unknown): string[] {
  const parsed = disabledBuiltInsSchema.safeParse(raw);
  if (!parsed.success) return [];
  const wanted = new Set(parsed.data);
  return BUILT_IN_EXTERNAL_AGENTS.map((agent) => agent.id).filter((id) => wanted.has(id));
}

/** The MCP tools Orvlet can offer an external agent (the names of `orvlet mcp serve`), row 3100. */
export const EXTERNAL_AGENT_MCP_TOOL_NAMES = [
  "list_workspaces",
  "start_task",
  "list_tasks",
  "get_task",
  "read_transcript",
  "list_models",
  "get_usage",
  "search_knowledge",
  "read_project",
  "create_project",
  "clone_project",
  "update_project",
  "delete_project",
] as const;
export type ExternalAgentMcpToolName = (typeof EXTERNAL_AGENT_MCP_TOOL_NAMES)[number];
/** The read-only set offered when the user turns the switch on; writes stay opt-in. */
export const EXTERNAL_AGENT_MCP_DEFAULT_TOOLS: readonly ExternalAgentMcpToolName[] = [
  "list_workspaces",
  "list_tasks",
  "get_task",
  "read_transcript",
  "list_models",
  "get_usage",
  "read_project",
];

const externalAgentMcpToolsSchema = z
  .record(
    externalAgentIdSchema,
    z.array(z.enum(EXTERNAL_AGENT_MCP_TOOL_NAMES)).max(32),
  )
  .default({});
export type ExternalAgentMcpTools = Readonly<Record<string, readonly ExternalAgentMcpToolName[]>>;

/** Reads the optional top-level `mcpTools` map of external-agents.json; invalid entries are dropped. */
export function parseExternalAgentMcpTools(raw: unknown): ExternalAgentMcpTools {
  const parsed = externalAgentMcpToolsSchema.safeParse(raw);
  if (!parsed.success) return {};
  const result: Record<string, ExternalAgentMcpToolName[]> = {};
  for (const [id, tools] of Object.entries(parsed.data)) {
    const unique = [...new Set(tools)];
    if (unique.length > 0) result[id] = unique;
  }
  return result;
}

const externalAgentModeApprovalsSchema = z.record(externalAgentIdSchema, z.boolean()).default({});
export type ExternalAgentModeApprovals = Readonly<Record<string, boolean>>;

/**
 * Reads the optional top-level `modeApprovals` map of external-agents.json (row 3098): agents whose
 * approval requests follow the task's permission mode. Absent or invalid means every request asks.
 */
export function parseExternalAgentModeApprovals(raw: unknown): ExternalAgentModeApprovals {
  const parsed = externalAgentModeApprovalsSchema.safeParse(raw);
  if (!parsed.success) return {};
  return Object.fromEntries(Object.entries(parsed.data).filter(([, on]) => on));
}

/**
 * The optional top-level `clientTerminals` map of external-agents.json (row 3099): agents that may run their commands through
 * Orvlet terminals (each command still asks first). Absent or invalid means no agent is offered terminals.
 */
export function parseExternalAgentClientTerminals(raw: unknown): ExternalAgentModeApprovals {
  return parseExternalAgentModeApprovals(raw);
}

/** One agent's tools; an absent entry means the bridge is off for that agent. */
export function externalAgentMcpToolsFor(
  tools: ExternalAgentMcpTools,
  agentId: string,
): readonly ExternalAgentMcpToolName[] {
  return tools[agentId] ?? [];
}

/** Parses the custom-entry file content. Throws when the file itself is not a valid config. */
export function parseExternalAgentsConfig(raw: unknown): ParsedExternalAgentsConfig {
  const config = externalAgentsConfigSchema.parse(raw);
  const agents: CustomExternalAgent[] = [];
  const skipped: Array<{ index: number; message: string }> = [];
  const seen = new Set<string>();
  config.agents.forEach((candidate, index) => {
    const parsed = customExternalAgentSchema.safeParse(candidate);
    if (!parsed.success) {
      skipped.push({ index, message: parsed.error.issues[0]?.message ?? "Invalid entry." });
      return;
    }
    if (seen.has(parsed.data.id)) {
      skipped.push({ index, message: `Duplicate id ${parsed.data.id}.` });
      return;
    }
    seen.add(parsed.data.id);
    agents.push(parsed.data);
  });
  return separateInstanceAccounts(agents, config.agents, skipped, config.compactionSettings ?? {}, parseExternalAgentDisabledBuiltIns((config as { disabledBuiltIns?: unknown }).disabledBuiltIns));
}

/**
 * An instance must choose an account of its own, and two instances of an integration must not
 * choose the same one: otherwise one would silently use the other's login and billing. Such an
 * entry is skipped with its reason.
 */
function separateInstanceAccounts(
  agents: readonly CustomExternalAgent[],
  raw: readonly unknown[],
  skipped: Array<{ index: number; message: string }>,
  compactionSettings: Record<string, ExternalAgentCompactionSettings>,
  disabledBuiltIns: string[] = [],
): ParsedExternalAgentsConfig {
  const parents = new Map<string, Pick<ExternalAgentCatalogEntry, "accountEnv">>(
    BUILT_IN_EXTERNAL_AGENTS.map((agent) => [agent.id, agent]),
  );
  for (const agent of agents) if (agent.instanceOf === undefined) parents.set(agent.id, {});
  const accounts = new Set<string>();
  const kept: CustomExternalAgent[] = [];
  const homeOf = (agent: CustomExternalAgent): string | undefined => {
    const names = parents.get(agent.instanceOf ?? "")?.accountEnv;
    return names?.length ? agent.environment?.[names[0]!] : undefined;
  };
  for (const agent of agents) {
    if (agent.instanceOf === undefined) {
      kept.push(agent);
      continue;
    }
    const reject = (message: string) =>
      skipped.push({ index: raw.findIndex((item) => (item as { id?: unknown } | null)?.id === agent.id), message });
    const parent = parents.get(agent.instanceOf);
    if (!parent) {
      reject(`${agent.id} is an instance of ${agent.instanceOf}, which is not on this computer.`);
      continue;
    }
    const names = parent.accountEnv?.length ? parent.accountEnv : GENERIC_ACCOUNT_ENV;
    if (parent.accountEnv?.length && (
      agent.environment?.HOME !== undefined ||
      [...names, "HOME"].some((name) => agent.envValues?.[name] !== undefined || agent.sensitiveEnv?.includes(name))
    )) {
      reject(`${agent.id} must select its account only through ${names.join(" or ")} in environment and leave HOME unchanged.`);
      continue;
    }
    if (agent.sharedHome !== undefined) {
      const shadow = homeOf(agent);
      if (!parent.accountEnv?.includes("CODEX_HOME")) {
        reject(`${agent.id} sets a shared home, which only a Codex instance can have.`);
        continue;
      }
      if (!shadow) {
        reject(`${agent.id} shares ${agent.sharedHome} and must set CODEX_HOME to its own shadow home.`);
        continue;
      }
      if (shadow === agent.sharedHome) {
        reject(`${agent.id} must use a shadow home other than the shared home, or it would overwrite the shared login.`);
        continue;
      }
    }
    // An account variable set to an empty value is the integration's default account.
    const chosen = names.flatMap((name) => {
      const value = agent.environment?.[name];
      if (value === undefined) return [];
      return [`${name}=${value.length > 1 ? value.replace(/\/+$/u, "") : value}`];
    });
    if (chosen.length === 0) {
      reject(`${agent.id} must set ${names.join(" or ")} so it does not share another instance's account. An empty value means the default account.`);
      continue;
    }
    const account = `${agent.instanceOf}\u0000${chosen.sort().join("\u0000")}`;
    if (accounts.has(account) || (parent.accountEnv?.length && chosen.every((item) => item.endsWith("=")))) {
      reject(`${agent.id} uses the same account as ${chosen.every((item) => item.endsWith("=")) ? "the default instance" : "another instance"} of ${agent.instanceOf}.`);
      continue;
    }
    accounts.add(account);
    kept.push(agent);
  }
  return { agents: kept, compactionSettings, disabledBuiltIns, skipped };
}

export const HARNESS_BUNDLE_FORMAT = "orvlet-harness-bundle";
export const HARNESS_BUNDLE_VERSION = 1;

export const harnessBundleSchema = z
  .object({
    format: z.literal(HARNESS_BUNDLE_FORMAT),
    version: z.literal(HARNESS_BUNDLE_VERSION),
    /** A short human description shown by the importer. */
    description: z.string().trim().max(500).optional(),
    agents: z.array(z.unknown()).min(1).max(64),
  })
  .passthrough();

export interface ParsedHarnessBundle extends ParsedExternalAgentsConfig {
  readonly description?: string;
}

/**
 * Parses an importable harness bundle (`specs/external-agents.md`, "Harness bundles"): a JSON file
 * with the same entries the custom-entry document holds. A bundle never contains credentials; a
 * broken entry is skipped with its reason, the rest can still be imported.
 */
export function parseHarnessBundle(raw: unknown): ParsedHarnessBundle {
  const bundle = harnessBundleSchema.parse(raw);
  const parsed = parseExternalAgentsConfig({ version: 1, agents: bundle.agents });
  return {
    agents: parsed.agents,
    compactionSettings: parsed.compactionSettings,
    disabledBuiltIns: parsed.disabledBuiltIns,
    skipped: parsed.skipped,
    ...(bundle.description ? { description: bundle.description } : {}),
  };
}

export function customAgentToCatalogEntry(agent: CustomExternalAgent): ExternalAgentCatalogEntry {
  if (agent.aguiUrl !== undefined) {
    return {
      id: agent.id,
      title: agent.title,
      candidates: [],
      installHint: "An AG-UI agent on this computer; start it before running a task.",
      env: [],
      source: "custom",
      endpoint: agent.aguiUrl,
    };
  }
  const command = agent.command ?? "";
  return {
    id: agent.id,
    title: agent.title,
    candidates: [{ command, args: [...agent.args], ...(agent.protocol && agent.protocol !== "acp" ? { protocol: agent.protocol } : {}) }],
    installHint: `Check that ${command} is installed.`,
    env: [...agent.env],
    source: "custom",
    ...(agent.envValues ? { envValues: agent.envValues } : {}),
    ...(agent.sensitiveEnv && agent.sensitiveEnv.length > 0 ? { sensitiveEnv: [...agent.sensitiveEnv] } : {}),
    ...(agent.disabled ? { disabled: true } : {}),
    ...(agent.accent ? { accent: agent.accent } : {}),
    ...(agent.registry ? { registry: agent.registry } : {}),
  };
}

/** An instance runs its integration's program with its own environment and its own id. */
function instanceCatalogEntry(
  agent: CustomExternalAgent,
  parent: ExternalAgentCatalogEntry,
): ExternalAgentCatalogEntry {
  const accountEnv = new Set(parent.accountEnv ?? []);
  return {
    ...parent,
    id: agent.id,
    title: agent.title,
    // An account variable named by the parent would carry the default account into this instance.
    env: [...new Set([...parent.env, ...agent.env])].filter((name) => !accountEnv.has(name)),
    source: "custom",
    integration: parent.integration ?? parent.id,
    ...(agent.envValues ? { envValues: { ...agent.envValues } } : {}),
    ...(agent.sensitiveEnv && agent.sensitiveEnv.length > 0 ? { sensitiveEnv: [...agent.sensitiveEnv] } : {}),
    ...(agent.disabled ? { disabled: true } : {}),
    ...(agent.accent ? { accent: agent.accent } : {}),
    ...(agent.environment ? { environment: { ...agent.environment } } : {}),
    ...(agent.sharedHome ? { sharedHome: agent.sharedHome } : {}),
  };
}

/** Built-in entries first, then custom entries. An instance needs its integration in the catalog. */
export function buildExternalAgentCatalog(
  custom: readonly CustomExternalAgent[],
  disabledBuiltIns: readonly string[] = [],
): ExternalAgentCatalogEntry[] {
  const turnedOff = new Set(disabledBuiltIns);
  const catalog = [
    ...BUILT_IN_EXTERNAL_AGENTS.map((entry) => (turnedOff.has(entry.id) ? { ...entry, disabled: true } : entry)),
    ...custom.filter((agent) => agent.instanceOf === undefined).map(customAgentToCatalogEntry),
  ];
  const instances = custom.flatMap((agent) => {
    const parent = catalog.find((entry) => entry.id === agent.instanceOf);
    return parent ? [instanceCatalogEntry(agent, parent)] : [];
  });
  return [...catalog, ...instances];
}

const BASE_ENV_NAMES = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "TERM",
  "SSH_AUTH_SOCK",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "NODE_EXTRA_CA_CERTS",
];
const BASE_ENV_PREFIXES = ["LC_", "XDG_"];

/**
 * The environment an external agent starts with: a fixed base (login, locale, proxy) plus the
 * entry's named variables. Nothing else from Orvlet's environment is passed.
 */
export function buildExternalAgentEnv(
  source: Readonly<Record<string, string | undefined>>,
  extraNames: readonly string[],
  /** An instance's own values; a leading `~/` is the user's home. */
  instanceEnvironment?: Readonly<Record<string, string>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  const names = new Set([...BASE_ENV_NAMES, ...extraNames]);
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (key.startsWith("ORVLET_")) continue;
    if (names.has(key) || BASE_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      env[key] = value;
    }
  }
  // Touch ID for SSH keys (specs/touch-id-ssh-auth.md): the external agent signs through the gate.
  const gate = gatedSshAuthSock(source);
  if (gate) env.SSH_AUTH_SOCK = gate;
  const home = source.HOME;
  for (const [key, value] of Object.entries(instanceEnvironment ?? {})) {
    // An empty value means "the default": the variable stays unset so the tool picks its own folder.
    if (value === "") {
      delete env[key];
      continue;
    }
    env[key] = home && value.startsWith("~/") ? `${home}${value.slice(1)}` : value;
  }
  return env;
}

/** What the Agent menu and Settings show for one entry. */
export interface ExternalAgentListItem {
  id: string;
  title: string;
  source: "builtIn" | "custom";
  /** Set on a named instance: the integration it configures. */
  integration?: string;
  /** Folder that holds this agent's threads ("" is the default folder); an existing task moves only between equal values. */
  accountHome?: string;
  /** Set when another instance of the integration is signed in to the same account. */
  accountConflict?: string;
  installed: boolean;
  /** The resolved command line when installed, for display. */
  commandLine?: string;
  installHint: string;
  env: string[];
  /** Custom entries only: the stored command and args, for editing. */
  command?: string;
  args?: string[];
  /** AG-UI entries only: the loopback endpoint URL. */
  endpoint?: string;
  /** The agent's own sign-in instruction (text only). */
  loginHint?: string;
  /** The exact command the Update action would run (shown before it runs). */
  updateCommand?: string;
  /** The exact command the Sign out action would run: the tool's own, so it forgets its own credentials. */
  signOutCommand?: string;
  /** Custom entries: the values set for this agent only (never secrets), and whether it is turned off. */
  envValues?: Record<string, string>;
  /** Custom entries: names of sensitive values; the values are in the credential store and never listed here (row 3104). */
  sensitiveEnv?: string[];
  disabled?: boolean;
  /** Custom entries: the entry's own accent colour (row 3104). */
  accent?: string;
  /** Set when an administrator does not allow this agent: it cannot start, its task history stays. */
  blockedReason?: string;
  /** The protocol of the resolved (or first) command. */
  protocol?: ExternalAgentProtocol;
  /** Custom entries installed from the ACP Registry. */
  registry?: NonNullable<CustomExternalAgent["registry"]>;
  /** Local Host compaction preferences for the selected protocol. */
  compactionSettings?: ExternalAgentCompactionSettings;
  /** OpenCode's existing-server connection and last checked gate (row 3114). */
  openCodeServer?: OpenCodeServerStatus;
  /** Cursor's write-only credential-store status (row 3109); never carries the key value. */
  cursorAuth?: CursorLocalStatus;
}

export interface ExternalAgentListResult {
  agents: ExternalAgentListItem[];
  /** Set when the custom-entry file could not be read or parsed; it is never rewritten silently. */
  configError?: string;
  configSkipped?: Array<{ index: number; message: string }>;
  configPath: string;
}

/** Quotes one argv element for display only (never executed through a shell). */
export function displayCommandLine(command: string, args: readonly string[]): string {
  return [command, ...args]
    .map((part) => (/^[\w./:@=+,-]+$/u.test(part) ? part : JSON.stringify(part)))
    .join(" ");
}

/** One slash command or skill an external agent announced (row 3096). */
export const externalAgentCommandSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  inputHint: z.string().optional(),
});
export type ExternalAgentCommand = z.infer<typeof externalAgentCommandSchema>;

/** One option an external agent reports (models, modes, reasoning effort, approval mode; row 3095). */
export const externalAgentOptionSchema = z.object({
  id: z.string().min(1), name: z.string(), category: z.enum(["model", "mode", "thought_level", "other"]),
  currentValue: z.string(), description: z.string().optional(), allowCustom: z.boolean().optional(),
  values: z.array(z.object({ id: z.string(), name: z.string(), description: z.string().optional() })),
});
export type ExternalAgentOptionView = z.infer<typeof externalAgentOptionSchema>;

/** Runtime-validated task option results, shared by the task protocol and its UI. */
export const externalAgentSessionOptionsSchema = z.object({
  execution: z.object({ transport: z.literal("opencode-http"), planMode: z.boolean() }).optional(),
  options: z.array(externalAgentOptionSchema),
  commands: z.array(externalAgentCommandSchema),
});
export type ExternalAgentSessionOptionsView = z.infer<typeof externalAgentSessionOptionsSchema>;
