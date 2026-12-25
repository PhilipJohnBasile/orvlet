// Local Host implementation of IExternalAgentService (specs/external-agents.md, "Catalog and
// detection" and "Custom entries"). Asynchronous I/O only. The custom-entry file is written
// atomically under a file lock with mode 0600; unknown fields of other entries are kept; an invalid
// file is reported and never rewritten.
import {
  EXTERNAL_AGENT_MCP_TOOL_NAMES,
  buildExternalAgentEnv,
  customExternalAgentSchema,
  displayCommandLine,
  externalAgentCompactionSettingsSchema,
  externalAgentIdSchema,
  parseExternalAgentDisabledBuiltIns,
  parseExternalAgentMcpTools,
  parseExternalAgentClientTerminals,
  parseExternalAgentModeApprovals,
  parseOpenCodeServers,
} from "@orvlet/shared/external-agents";
import { agentSignOutPlan } from "@orvlet/shared/external-agent-accounts-node";
import type { OpenCodeServerSettings } from "@orvlet/shared/opencode-server";
import { CURSOR_AGENT_ID } from "@orvlet/shared/cursor-local";
import {
  listExternalAgents,
  loadExternalAgentCatalog,
  resolveExternalAgentCommand,
  resolveExternalAgentsConfigPath,
  type ExternalAgentLookupEnv,
} from "@orvlet/shared/external-agents-node";
import { dirname, join } from "node:path";
import {
  isExternalAgentAllowed,
  MANAGED_REQUIREMENT_BLOCKED_MESSAGE,
} from "@orvlet/shared/managed-requirements";
import { loadManagedRequirements } from "@orvlet/shared/managed-requirements-node";
import { readAgentVersion, runAgentUpdate } from "./agentMaintenance.js";
import { MissingAgentCommands } from "./missingAgentCommands.js";
import { createAgentSessionOps } from "./agentSessionOps.js";
import { applySensitiveEnv, deleteSensitiveEnv, sensitiveEnvKey } from "./agentSensitiveEnv.js";
import { createCursorLocalAccess } from "./cursorLocalAccess.js";
import {
  mutateExternalAgentsConfig,
  rawExternalAgentEntryId as entryId,
  readRawExternalAgentsConfig as readRawConfig,
  type RawExternalAgentsConfig as RawConfig,
} from "./externalAgentsConfigFile.js";
import type { OpenCodeServerFetch } from "./opencodeServerClient.js";
import { createOpenCodeServerAccess } from "./opencodeServerSettings.js";
import type { ICredentialService } from "../credential/credential.js";
import {
  fetchAcpRegistry,
  installRegistryAgent,
  removeManagedAgentFolder,
  type AcpRegistry,
  type FetchLike,
} from "./acpRegistry.js";
import type { ExternalAgentMcpToolsView, ExternalAgentModeApprovalsView, IExternalAgentService } from "./externalAgents.js";

export interface ExternalAgentServiceOptions {
  env?: ExternalAgentLookupEnv;
  /** Replaces the network (tests). */
  fetch?: FetchLike;
  /** Replaces the network for the OpenCode server connection (tests); defaults to `fetch`. */
  openCodeFetch?: OpenCodeServerFetch;
  registryUrl?: string;
  npmCommand?: string;
  /** The Host's credential store; the OpenCode server password is only ever kept here. */
  credentials?: Pick<ICredentialService, "load" | "loadStored" | "save" | "delete">;
}

export function createExternalAgentService(options: ExternalAgentServiceOptions = {}): IExternalAgentService & { disposeAll(): void } {
  const env = (): ExternalAgentLookupEnv => options.env ?? (process.env as ExternalAgentLookupEnv);
  const configPath = () => resolveExternalAgentsConfigPath(env());
  const credentials = options.credentials;

  const mutateOpenCodeSettings = async (
    change: (current: Record<string, OpenCodeServerSettings>) => Record<string, OpenCodeServerSettings>,
  ) =>
    mutateExternalAgentsConfig(configPath(), (raw) => {
      const next = change({ ...parseOpenCodeServers(raw.opencodeServers) });
      const nextRaw: RawConfig = { ...raw, version: 1, agents: [...raw.agents], opencodeServers: next };
      if (Object.keys(next).length === 0) delete nextRaw.opencodeServers;
      return nextRaw;
    });

  const openCodeServer = createOpenCodeServerAccess({
    readSettings: async () => parseOpenCodeServers((await readRawConfig(configPath())).opencodeServers),
    writeSettings: mutateOpenCodeSettings,
    ...(credentials ? { credentials } : {}),
    ...(options.openCodeFetch ? { fetchImpl: options.openCodeFetch } : {}),
  });
  const cursorLocal = createCursorLocalAccess({ env, ...(credentials ? { credentials } : {}) });

  const availability = new MissingAgentCommands(env);
  const list = () => availability.observe(async () => {
    const result = await listExternalAgents(env());
    const { requirements } = await loadManagedRequirements({ env: env() });
    const allowed =
      requirements?.allowedAgents === undefined
        ? result
        : {
            ...result,
            agents: result.agents.map((agent) =>
              isExternalAgentAllowed(requirements, agent.id)
                ? agent
                : { ...agent, installed: false, blockedReason: MANAGED_REQUIREMENT_BLOCKED_MESSAGE },
            ),
          };
    return {
      ...allowed,
      agents: await Promise.all(
        allowed.agents.map(async (agent) => {
          if (agent.id === "opencode") {
            const status = await openCodeServer.status("opencode");
            return { ...agent, ...(status.configured && !agent.blockedReason ? { installed: true } : {}), openCodeServer: status };
          }
          if (agent.id === CURSOR_AGENT_ID) {
            return { ...agent, cursorAuth: await cursorLocal.authStatus() };
          }
          return agent;
        }),
      ),
    };
  });
  let loadedRegistry: AcpRegistry | undefined;
  const resolveInstalled = async (id: string) => {
    const snapshot = await loadExternalAgentCatalog(env());
    const entry = snapshot.catalog.find((candidate) => candidate.id === id);
    if (!entry) throw new Error(`There is no agent named ${id}.`);
    const resolved = await resolveExternalAgentCommand(entry, env());
    if (!resolved) throw new Error(`${entry.title} is not installed on this computer.`);
    return resolved;
  };
  const agentSessionOps = createAgentSessionOps({
    resolveInstalled,
    env,
    importsPath: () => join(dirname(configPath()), "agent-session-imports.json"),
    readSensitive: async (id, names) => {
      const values: Record<string, string> = {};
      for (const name of names) {
        const value = await credentials?.load(sensitiveEnvKey(id, name));
        if (value !== null && value !== undefined) values[name] = value;
      }
      if (id === CURSOR_AGENT_ID) {
        const apiKey = await cursorLocal.loadApiKey();
        if (apiKey !== undefined) values.CURSOR_API_KEY = apiKey;
      }
      return values;
    },
  });
  const readMcpTools = async (): Promise<ExternalAgentMcpToolsView> => {
    try {
      return { tools: { ...parseExternalAgentMcpTools((await readRawConfig(configPath())).mcpTools) } };
    } catch {
      // An unreadable file offers no tools; the Settings list reports the file error separately.
      return { tools: {} };
    }
  };

  const readModeApprovals = async (): Promise<ExternalAgentModeApprovalsView> => {
    try {
      return { agents: { ...parseExternalAgentModeApprovals((await readRawConfig(configPath())).modeApprovals) } };
    } catch {
      return { agents: {} };
    }
  };

  const readClientTerminals = async (): Promise<ExternalAgentModeApprovalsView> => {
    try {
      return { agents: { ...parseExternalAgentClientTerminals((await readRawConfig(configPath())).clientTerminals) } };
    } catch {
      return { agents: {} };
    }
  };

  const mutate = (change: (agents: unknown[]) => unknown[]) =>
    mutateExternalAgentsConfig(configPath(), (raw) => ({ ...raw, version: 1, agents: change([...raw.agents]) }));

  const saveBooleanAgentMap = async (key: "clientTerminals" | "modeApprovals", parse: (raw: unknown) => Record<string, boolean>, id: string, enabled: boolean, readback: () => Promise<ExternalAgentModeApprovalsView>) => {
    if (!externalAgentIdSchema.safeParse(id).success) throw new Error(`There is no agent named ${id}.`);
    await mutateExternalAgentsConfig(configPath(), (raw) => {
      const current = { ...parse(raw[key]) };
      if (enabled) current[id] = true; else delete current[id];
      return { ...raw, version: 1, agents: [...raw.agents], [key]: current };
    });
    return readback();
  };

  return {
    listAgents: list,
    disposeAll: () => availability.dispose(),
    onDidChangeAvailability: availability.onDidChangeAvailability,
    refreshMissingAgentCommands: () => availability.refresh(),

    getMcpTools: readMcpTools,

    getModeApprovals: readModeApprovals,

    getClientTerminals: readClientTerminals,

    saveClientTerminal: ({ id, enabled }) => saveBooleanAgentMap("clientTerminals", (raw) => ({ ...parseExternalAgentClientTerminals(raw) }), id, enabled, readClientTerminals),

    async saveBuiltInDisabled({ id, disabled }) {
      if (parseExternalAgentDisabledBuiltIns([id]).length === 0) throw new Error(`There is no built-in agent named ${id}.`);
      await mutateExternalAgentsConfig(configPath(), (raw) => {
        const current = new Set(parseExternalAgentDisabledBuiltIns(raw.disabledBuiltIns));
        if (disabled) current.add(id); else current.delete(id);
        return { ...raw, version: 1, agents: [...raw.agents], disabledBuiltIns: parseExternalAgentDisabledBuiltIns([...current]) };
      });
      return list();
    },

    saveModeApproval: ({ id, enabled }) => saveBooleanAgentMap("modeApprovals", (raw) => ({ ...parseExternalAgentModeApprovals(raw) }), id, enabled, readModeApprovals),

    async saveMcpTools({ id, tools }) {
      if (!externalAgentIdSchema.safeParse(id).success) throw new Error(`There is no agent named ${id}.`);
      const known = new Set<string>(EXTERNAL_AGENT_MCP_TOOL_NAMES);
      const selected = [...new Set(tools.map((tool) => tool.trim()).filter(Boolean))];
      const unknown = selected.find((tool) => !known.has(tool));
      if (unknown) throw new Error(`Unknown Orvlet MCP tool: ${unknown}.`);
      await mutateExternalAgentsConfig(configPath(), (raw) => {
        const current = { ...parseExternalAgentMcpTools(raw.mcpTools) } as Record<string, readonly string[]>;
        if (selected.length === 0) delete current[id];
        else current[id] = selected;
        return { ...raw, version: 1, agents: [...raw.agents], mcpTools: current };
      });
      return readMcpTools();
    },

    async saveCustomAgent({ entry, previousId }) {
      const parsed = customExternalAgentSchema.safeParse({
        id: entry.id,
        title: entry.title,
        instanceOf: entry.instanceOf,
        ...(entry.command !== undefined ? { command: entry.command } : {}),
        ...(entry.aguiUrl !== undefined ? { aguiUrl: entry.aguiUrl } : {}),
        args: entry.args ?? [],
        env: entry.env ?? [],
        ...(entry.envValues ? { envValues: entry.envValues } : {}),
        ...(entry.sensitiveEnv && entry.sensitiveEnv.length > 0 ? { sensitiveEnv: entry.sensitiveEnv } : {}),
        ...(entry.disabled ? { disabled: true } : {}),
        ...(entry.accent ? { accent: entry.accent } : {}),
        ...(entry.protocol ? { protocol: entry.protocol } : {}),
      });
      if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "The agent entry is not valid.");
      const replaced = previousId ?? parsed.data.id;
      await mutateExternalAgentsConfig(configPath(), async (raw) => {
        const agents = [...raw.agents];
        const conflict = agents.some((agent) => entryId(agent) === parsed.data.id && entryId(agent) !== replaced);
        if (conflict) throw new Error(`An agent with the id ${parsed.data.id} already exists.`);
        const index = agents.findIndex((agent) => entryId(agent) === replaced);
        const previous = index >= 0 && typeof agents[index] === "object" ? (agents[index] as Record<string, unknown>) : {};
        if (previous.instanceOf !== parsed.data.instanceOf) throw new Error("The account binding changed. Refresh Coding agents before editing.");
        if (parsed.data.instanceOf) {
          if (previousId !== parsed.data.id || Object.keys(entry).some((key) => !["id", "title", "instanceOf", "accent", "disabled"].includes(key))) {
            throw new Error("Only the name, accent and enabled state of a named account can change here.");
          }
          const { title, accent, disabled } = parsed.data;
          agents[index] = { ...previous, title, accent, disabled };
          return { ...raw, agents };
        }
        // Check identity and collisions under the file lock before changing any credentials.
        const previousNames = Array.isArray(previous.sensitiveEnv) ? previous.sensitiveEnv.filter((key): key is string => typeof key === "string") : [];
        await applySensitiveEnv(credentials, { previousId: replaced, id: parsed.data.id, names: parsed.data.sensitiveEnv ?? [], values: entry.sensitiveEnvValues ?? {}, previousNames });
        const value: Record<string, unknown> = { ...previous, ...parsed.data };
        if (parsed.data.aguiUrl !== undefined) delete value.command;
        else delete value.aguiUrl;
        if (index >= 0) agents[index] = value;
        else agents.push(value);
        return { ...raw, agents };
      });
      return list();
    },

    async removeCustomAgent({ id }) {
      const parsedId = externalAgentIdSchema.safeParse(id);
      if (!parsedId.success) throw new Error("Not a valid agent id.");
      let managedDir: string | undefined;
      let sensitiveNames: string[] = [];
      await mutate((agents) => {
        const known = agents.find((agent) => entryId(agent) === id) as { registry?: { managedDir?: unknown }; sensitiveEnv?: string[] } | undefined;
        sensitiveNames = known?.sensitiveEnv ?? [];
        if (typeof known?.registry?.managedDir === "string") managedDir = known.registry.managedDir;
        return agents.filter((agent) => entryId(agent) !== id);
      });
      await deleteSensitiveEnv(credentials, id, sensitiveNames);
      // Only the Orvlet-owned folder of a registry install is deleted; the check lives in the helper.
      if (managedDir) await removeManagedAgentFolder(dirname(configPath()), managedDir);
      return list();
    },

    async saveCompactionSettings({ id, settings }) {
      if (!externalAgentIdSchema.safeParse(id).success) throw new Error("Not a valid agent id.");
      const parsed = externalAgentCompactionSettingsSchema.safeParse(settings);
      if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "The compaction settings are not valid.");
      const snapshot = await loadExternalAgentCatalog(env());
      const entry = snapshot.catalog.find((candidate) => candidate.id === id);
      if (!entry?.candidates.some((candidate) => candidate.protocol === "claude-stream-json")) {
        throw new Error(`${id} does not use Claude's supported streaming protocol.`);
      }
      await mutateExternalAgentsConfig(configPath(), (raw) => {
        const current = { ...raw.compactionSettings };
        if (Object.keys(parsed.data).length === 0) delete current[id];
        else current[id] = parsed.data;
        return { ...raw, version: 1, agents: [...raw.agents], compactionSettings: current };
      });
      return list();
    },

    ...agentSessionOps,

    async getAgentVersion({ id }) {
      const resolved = await resolveInstalled(id);
      const version = await readAgentVersion(resolved.executablePath, buildExternalAgentEnv(env(), resolved.entry.env));
      return version ? { version } : {};
    },

    async updateAgent({ id, confirmedCommand }) {
      const resolved = await resolveInstalled(id);
      const updateArgs = resolved.entry.updateArgs;
      if (!updateArgs) throw new Error(`${resolved.entry.title} has no update command Orvlet knows; update it with its own installer.`);
      const exact = displayCommandLine(resolved.executablePath, updateArgs);
      if (confirmedCommand !== exact) throw new Error("Confirm the exact update command before it runs.");
      return runAgentUpdate(resolved.executablePath, updateArgs, buildExternalAgentEnv(env(), resolved.entry.env));
    },

    async signOutAgent({ id, confirmedCommand }) {
      const resolved = await resolveInstalled(id);
      const plan = await agentSignOutPlan(resolved.entry, resolved.executablePath, resolved.protocol, env());
      if (!plan) throw new Error(`${resolved.entry.title} has no verified sign-out command. Sign out in the tool itself.`);
      if (confirmedCommand !== plan.command) throw new Error("Confirm the exact sign-out command before it runs.");
      const outcome = await runAgentUpdate(resolved.executablePath, plan.args, plan.env);
      if (id === CURSOR_AGENT_ID) await cursorLocal.clearApiKey().catch(() => undefined);
      return outcome;
    },

    async saveCursorApiKey({ apiKey }) {
      await cursorLocal.saveApiKey(apiKey);
      return list();
    },

    async clearCursorApiKey() {
      await cursorLocal.clearApiKey();
      return list();
    },

    inspectCursorConfig({ workspacePath }) {
      return cursorLocal.inspectConfig(workspacePath);
    },

    async saveOpenCodeServer(input) {
      return openCodeServer.save(input);
    },

    async testOpenCodeServer(input) {
      return openCodeServer.test(input);
    },

    async refreshOpenCodeServer(input) {
      return openCodeServer.refresh(input);
    },

    async removeOpenCodeServer(input) {
      return openCodeServer.remove(input);
    },

    async fetchRegistry() {
      loadedRegistry = await fetchAcpRegistry({
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.registryUrl ? { url: options.registryUrl } : {}),
      });
      return loadedRegistry;
    },

    async installRegistryAgent({ id, confirmedDownload }) {
      if (confirmedDownload !== true) throw new Error("Confirm the download before an agent is installed.");
      const agent = loadedRegistry?.agents.find((candidate) => candidate.id === id);
      if (!loadedRegistry || !agent) throw new Error("Refresh the registry first; that agent is not in the loaded list.");
      const configDir = dirname(configPath());
      // Refuse a clash with a built-in id before anything is downloaded.
      const idCheck = customExternalAgentSchema.safeParse({ id: agent.id, title: agent.name, command: "check", args: [], env: [] });
      if (!idCheck.success) {
        throw new Error(
          `${agent.name} (${agent.id}) is already built in as ${agent.id}. Install its command line tool yourself, or set the built-in entry's command in Settings; the registry never replaces a built-in agent.`,
        );
      }
      const installed = await installRegistryAgent({
        agent,
        configDir,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.npmCommand ? { npmCommand: options.npmCommand } : {}),
      });
      const parsed = customExternalAgentSchema.safeParse({
        id: agent.id,
        title: agent.name,
        command: installed.command,
        args: installed.args,
        env: [],
        registry: {
          id: agent.id,
          version: installed.version,
          source: loadedRegistry.source,
          ...(agent.license ? { license: agent.license } : {}),
          managedDir: installed.managedDir,
        },
      });
      if (!parsed.success) {
        await removeManagedAgentFolder(configDir, installed.managedDir);
        throw new Error(parsed.error.issues[0]?.message ?? "The registry entry cannot be used as an agent.");
      }
      try {
        await mutate((agents) => {
          if (agents.some((existing) => entryId(existing) === parsed.data.id)) {
            throw new Error(`An agent with the id ${parsed.data.id} already exists.`);
          }
          return [...agents, parsed.data];
        });
      } catch (error) {
        await removeManagedAgentFolder(configDir, installed.managedDir);
        throw error;
      }
      return list();
    },
  };
}
