// What a repository's own configuration files may set (specs/project-config-trust.md).
//
// Project files (`orvlet.json`, `.orvlet/config.json` from the repository root down, and an explicit
// project config path) come with the repository, so they may narrow what the agent does but never
// widen permissions, network egress, certificate trust or storage. Keys that only enable something
// the user could have turned off apply only in an explicitly trusted folder. Pure: no I/O.
import { isAbsolute, relative, resolve } from "node:path";
import { DefaultRuntimeConfig, type RuntimeConfigPatch } from "@orvlet/contracts";

/** Most to least logging: a project may only move right (specs/project-config-trust.md). */
export const PROJECT_CONFIG_LOG_LEVEL_ORDER = ["debug", "info", "warn", "error"] as const;
type LogLevel = (typeof PROJECT_CONFIG_LOG_LEVEL_ORDER)[number];
type HistoryPersistence = "save-all" | "none";

/** Least to most permissive (specs/project-config-trust.md, "Mode order"). */
export const PROJECT_CONFIG_MODE_ORDER = ["plan", "build", "edit", "auto", "yolo"] as const;
export type ProjectConfigPermissionMode = (typeof PROJECT_CONFIG_MODE_ORDER)[number];

export interface ProjectConfigPolicyContext {
  /** Whether the working folder has an explicit `trusted` folder-trust decision. */
  folderTrusted: boolean;
  /** The permission mode in effect before this project file (user file, else the default). */
  modeLimit: ProjectConfigPermissionMode;
  /** The logging level in effect below the project layer; a project may only raise it. */
  loggingLevel?: LogLevel;
  /** The history choice below the project layer; a project may only turn persistence off. */
  historyPersistence?: HistoryPersistence;
  /** The user's byte cap on prompt history (0 = none); a project may only lower it (row 1935). */
  historyMaxBytes?: number;
  /** The subagent caps and delegation below the project layer; a project may only narrow them. */
  subagents?: {
    maxDepth?: number;
    maxConcurrent?: number;
    maxSpawns?: number;
    maxWebSearches?: number;
    delegation?: string;
  };
  /** The project file's base folder; `skills.roots` must stay inside it. */
  baseDir?: string;
}

export interface ProjectConfigPolicyResult {
  config: RuntimeConfigPatch;
  /** Key paths a project file can never set. Names only, never values. */
  userOnly: string[];
  /** Key paths ignored because the folder is not trusted. Names only, never values. */
  needsTrust: string[];
  /** The mode limit for the next (deeper) project file. */
  modeLimit: ProjectConfigPermissionMode;
}

/** The strictest context, used when a caller has no trust or user-mode information. */
export const STRICTEST_PROJECT_CONFIG_POLICY: ProjectConfigPolicyContext = Object.freeze({
  folderTrusted: false,
  modeLimit: "build",
});

export function projectConfigModeRank(mode: string | undefined): number {
  const rank = PROJECT_CONFIG_MODE_ORDER.indexOf(mode as ProjectConfigPermissionMode);
  return rank === -1 ? Number.POSITIVE_INFINITY : rank;
}

export function toProjectConfigModeLimit(mode: string | undefined): ProjectConfigPermissionMode {
  return projectConfigModeRank(mode) === Number.POSITIVE_INFINITY
    ? STRICTEST_PROJECT_CONFIG_POLICY.modeLimit
    : (mode as ProjectConfigPermissionMode);
}

function hasKeys(value: object | undefined): boolean {
  return value !== undefined && Object.keys(value).length > 0;
}

export function applyProjectConfigPolicy(
  input: RuntimeConfigPatch,
  context: ProjectConfigPolicyContext,
): ProjectConfigPolicyResult {
  const userOnly: string[] = [];
  const needsTrust: string[] = [];
  const config: RuntimeConfigPatch = { ...input };
  let modeLimit = context.modeLimit;

  // Egress and certificate trust: provider requests carry API keys and Bash children inherit these.
  if (config.network) {
    for (const key of Object.keys(config.network)) userOnly.push(`network.${key}`);
    delete config.network;
  }
  // Sessions, plugin caches, MCP sign-ins and model I/O records must not move into a repository.
  if (config.storage) {
    for (const key of Object.keys(config.storage)) userOnly.push(`storage.${key}`);
    delete config.storage;
  }

  if (config.permission) {
    const permission = { ...config.permission };
    if (permission.allowedTools !== undefined) {
      userOnly.push("permission.allowedTools");
      delete permission.allowedTools;
    }
    if (permission.autoApproveHighRisk === true) {
      userOnly.push("permission.autoApproveHighRisk");
      delete permission.autoApproveHighRisk;
    }
    if (permission.allowMediumRiskInAuto === true) {
      userOnly.push("permission.allowMediumRiskInAuto");
      delete permission.allowMediumRiskInAuto;
    }
    if (permission.mode !== undefined) {
      if (projectConfigModeRank(permission.mode) <= projectConfigModeRank(modeLimit)) {
        modeLimit = toProjectConfigModeLimit(permission.mode);
      } else {
        userOnly.push("permission.mode");
        delete permission.mode;
      }
    }
    // A layer's `permission` object replaces the lower one (config-merger), which resets an absent
    // mode to the default. Keep a narrower user or outer-project mode instead of widening to it.
    if (
      hasKeys(permission) &&
      permission.mode === undefined &&
      projectConfigModeRank(modeLimit) < projectConfigModeRank(DefaultRuntimeConfig.permission.mode)
    ) {
      permission.mode = modeLimit;
    }
    if (hasKeys(permission)) config.permission = permission;
    else delete config.permission;
  }

  if (config.plugins) {
    const plugins = { ...config.plugins };
    // Inline plugin folders are enabled by default and their servers and hooks bypass the project
    // MCP approval; marketplaces are fetched sources. Neither is a project decision.
    if (plugins.dirs !== undefined) {
      userOnly.push("plugins.dirs");
      delete plugins.dirs;
    }
    if (plugins.extraKnownMarketplaces !== undefined) {
      userOnly.push("plugins.extraKnownMarketplaces");
      delete plugins.extraKnownMarketplaces;
    }
    if (!context.folderTrusted) {
      if (plugins.enabled === true) {
        needsTrust.push("plugins.enabled");
        delete plugins.enabled;
      }
      if (plugins.enabledPlugins) {
        const disabledOnly = Object.fromEntries(
          Object.entries(plugins.enabledPlugins).filter(([, enabled]) => enabled === false),
        );
        if (Object.keys(disabledOnly).length !== Object.keys(plugins.enabledPlugins).length) {
          needsTrust.push("plugins.enabledPlugins");
        }
        if (hasKeys(disabledOnly)) plugins.enabledPlugins = disabledOnly;
        else delete plugins.enabledPlugins;
      }
      if (plugins.options !== undefined) {
        needsTrust.push("plugins.options");
        delete plugins.options;
      }
    }
    if (hasKeys(plugins)) config.plugins = plugins;
    else delete config.plugins;
  }

  if (!context.folderTrusted && config.features) {
    const features = { ...config.features };
    for (const [key, value] of Object.entries(features)) {
      if (value === true) {
        needsTrust.push(`features.${key}`);
        delete features[key as keyof typeof features];
      }
    }
    if (hasKeys(features)) config.features = features;
    else delete config.features;
  }

  if (!context.folderTrusted) {
    // Turning skills or individual skills and commands on needs trust; turning them off does not.
    if (config.skills?.enabled === true) {
      needsTrust.push("skills.enabled");
      const { enabled: _enabled, ...skills } = config.skills;
      if (hasKeys(skills)) config.skills = skills;
      else delete config.skills;
    }
    for (const section of ["skillOverrides", "commandOverrides"] as const) {
      const overrides = config[section];
      if (!overrides) continue;
      const disabledOnly = Object.fromEntries(
        Object.entries(overrides).filter(([, value]) => value?.enable === false),
      );
      if (Object.keys(disabledOnly).length !== Object.keys(overrides).length) {
        needsTrust.push(section === "skillOverrides" ? "skill" : "command");
      }
      if (hasKeys(disabledOnly)) config[section] = disabledOnly;
      else delete config[section];
    }
  }

  if (config.subagents) {
    // Runaway caps and delegation only narrow (specs/subagent-delegation-controls.md): the layer
    // below is the user's value, else the spec default. `effort` pins how subagents run, so it
    // needs folder trust like the other keys that only turn something on.
    const subagents = { ...config.subagents };
    const capDefaults = { maxDepth: 3, maxConcurrent: 8, maxSpawns: 50, maxWebSearches: 100 } as const;
    for (const key of ["maxDepth", "maxConcurrent", "maxSpawns", "maxWebSearches"] as const) {
      const requested = subagents[key];
      if (requested === undefined) continue;
      const lower = context.subagents?.[key] ?? capDefaults[key];
      if (requested > lower) {
        userOnly.push(`subagents.${key}`);
        delete subagents[key];
      }
    }
    if (subagents.delegation !== undefined) {
      const order = ["off", "on_request", "proactive"] as const;
      const rank = (value: string) => order.indexOf(value as (typeof order)[number]);
      const lower = context.subagents?.delegation ?? "proactive";
      if (rank(subagents.delegation) > rank(lower) || rank(subagents.delegation) === -1) {
        userOnly.push("subagents.delegation");
        delete subagents.delegation;
      }
    }
    if (!context.folderTrusted && subagents.effort !== undefined) {
      needsTrust.push("subagents.effort");
      delete subagents.effort;
    }
    if (hasKeys(subagents)) config.subagents = subagents;
    else delete config.subagents;
  }

  if (!context.folderTrusted && config.memory?.use === true) {
    needsTrust.push("memory.use");
    const { use: _use, ...memory } = config.memory;
    if (hasKeys(memory)) config.memory = memory;
    else delete config.memory;
  }

  // Privacy and logging only narrow: less persistence, less logging.
  if (config.history?.persistence !== undefined) {
    const lower = context.historyPersistence ?? DefaultRuntimeConfig.history.persistence;
    if (config.history.persistence !== "none" && lower === "none") {
      userOnly.push("history.persistence");
      const { persistence: _persistence, ...history } = config.history;
      if (hasKeys(history)) config.history = history;
      else delete config.history;
    }
  }
  if (config.history?.maxBytes !== undefined) {
    const user = context.historyMaxBytes ?? DefaultRuntimeConfig.history.maxBytes;
    const requested = config.history.maxBytes;
    // A smaller non-zero cap keeps less; 0 or a larger cap would keep more than the user allows.
    if (user > 0 ? requested === 0 || requested > user : false) {
      userOnly.push("history.maxBytes");
      const { maxBytes: _maxBytes, ...history } = config.history;
      if (hasKeys(history)) config.history = history;
      else delete config.history;
    }
  }
  if (config.logging?.level !== undefined) {
    const lower = context.loggingLevel ?? DefaultRuntimeConfig.logging.level;
    const rank = (level: string) => PROJECT_CONFIG_LOG_LEVEL_ORDER.indexOf(level as LogLevel);
    if (rank(config.logging.level) < rank(lower)) {
      userOnly.push("logging.level");
      const { level: _level, ...logging } = config.logging;
      if (hasKeys(logging)) config.logging = logging;
      else delete config.logging;
    }
  }

  // Skill roots stay inside the project: resolved against the project folder, no escapes.
  if (config.skills?.roots !== undefined) {
    const base = context.baseDir;
    const inside: string[] = [];
    let refused = false;
    for (const root of config.skills.roots) {
      const absolute = base ? resolve(base, root) : undefined;
      const rel = absolute && base ? relative(base, absolute) : undefined;
      if (!absolute || rel === undefined || rel.startsWith("..") || isAbsolute(rel)) refused = true;
      else inside.push(absolute);
    }
    if (refused) userOnly.push("skills.roots");
    config.skills = { ...config.skills, roots: inside };
  }

  return { config, userOnly, needsTrust, modeLimit };
}

/**
 * The single warning for everything project files tried to set and were refused. Key paths only;
 * values (proxy URLs, paths, tool names) are never included.
 */
export function describeIgnoredProjectConfigKeys(input: {
  userOnly: readonly string[];
  needsTrust: readonly string[];
}): string | null {
  const userOnly = [...new Set(input.userOnly)].sort();
  const needsTrust = [...new Set(input.needsTrust)].sort();
  if (userOnly.length === 0 && needsTrust.length === 0) return null;
  const parts: string[] = [];
  if (userOnly.length > 0) {
    parts.push(
      `Project configuration cannot set ${userOnly.join(", ")}; set them in ~/.orvlet/cli/config.json, the environment or a command-line flag.`,
    );
  }
  if (needsTrust.length > 0) {
    parts.push(
      `${needsTrust.join(", ")} from project configuration apply only in a trusted folder (orvlet trust).`,
    );
  }
  return `${parts.join(" ")} These keys were ignored.`;
}
