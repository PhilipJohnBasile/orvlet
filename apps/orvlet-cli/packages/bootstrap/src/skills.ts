import { join, resolve } from "node:path";
import { createConfig } from "@orvlet/adapters/config";
import { createNodeSkillAdapter } from "@orvlet/adapters/skills";
import type {
  Logger,
  SkillContent,
  SkillDiagnostic,
  SkillLoadOutcome,
  SkillPort,
  SkillRoot,
} from "@orvlet/contracts";
import { resolveOrvletPlugins } from "./plugins.js";
import { collectDisabledPaths } from "./skill-command-overrides.js";

export interface ListOrvletSkillsOptions {
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  projectConfigPath?: string;
  skipProjectConfig?: boolean;
  skipUserConfig?: boolean;
  userConfigPath?: string;
  workingDirectory?: string;
}

export interface InspectOrvletSkillOptions extends ListOrvletSkillsOptions {
  name: string;
}

export interface OrvletSkillInspection {
  diagnostics: SkillDiagnostic[];
  skill: SkillContent;
}

const PROFILE_HOME_KEY = /^[a-f0-9]{32}$/u;

/** Profile homes are local, opaque-keyed directories under Orvlet's own storage root. */
export function resolveAgentProfileHomeRoot(
  cliStorageRoot: string,
  profileHomeKey: string,
): string {
  if (!PROFILE_HOME_KEY.test(profileHomeKey)) {
    throw new Error("Agent profile home key is invalid.");
  }
  return resolve(cliStorageRoot, "agent-profile-homes", profileHomeKey);
}

/** The skills directory owned by one profile; its low priority lets explicit configuration win. */
export function resolveAgentProfileSkillsRoot(
  cliStorageRoot: string,
  profileHomeKey: string,
): SkillRoot {
  return {
    path: join(resolveAgentProfileHomeRoot(cliStorageRoot, profileHomeKey), "skills"),
    scope: "user",
    source: "orvlet",
    priority: 0,
  };
}

/** Enforces a custom main-agent profile's optional skill-name allowlist on discovery and load. */
export function constrainSkillPortToAgentProfile(
  port: SkillPort,
  allowedSkills: readonly string[] | undefined,
): SkillPort {
  if (allowedSkills === undefined) return port;
  const allowed = new Set(allowedSkills.map((name) => name.trim()).filter(Boolean));
  const isAllowed = (skill: SkillContent["metadata"]): boolean =>
    allowed.has(skill.name) || Boolean(skill.qualifiedName && allowed.has(skill.qualifiedName));
  return {
    async discoverSkills(request, options) {
      const outcome = await port.discoverSkills(request, options);
      const skills = outcome.skills.filter(isAllowed);
      return { ...outcome, skills, totalDiscovered: skills.length };
    },
    async loadSkill(request, options) {
      const outcome = await port.discoverSkills(
        {
          workingDirectory: request.workingDirectory,
          ...(request.roots ? { roots: request.roots } : {}),
          ...(request.additionalRoots ? { additionalRoots: request.additionalRoots } : {}),
          ...(request.trace ? { trace: request.trace } : {}),
        },
        options,
      );
      const allowedRequest = outcome.skills.some(
        (skill) =>
          isAllowed(skill) && (skill.name === request.name || skill.qualifiedName === request.name),
      );
      if (!allowedRequest) {
        throw new Error("Skill is not available in the active agent profile.");
      }
      return await port.loadSkill(request, options);
    },
  };
}

export async function listOrvletSkills(
  options: ListOrvletSkillsOptions = {},
): Promise<SkillLoadOutcome> {
  const discovery = createSkillDiscovery(options);
  if (!discovery.enabled) {
    return {
      diagnostics: [],
      skills: [],
      totalDiscovered: 0,
    };
  }

  return await discovery.skillPort.discoverSkills({
    workingDirectory: discovery.workingDirectory,
  });
}

export async function inspectOrvletSkill(
  options: InspectOrvletSkillOptions,
): Promise<OrvletSkillInspection> {
  const discovery = createSkillDiscovery(options);
  if (!discovery.enabled) {
    throw new Error("Skills are disabled.");
  }

  const outcome = await discovery.skillPort.discoverSkills({
    workingDirectory: discovery.workingDirectory,
  });
  if (
    !outcome.skills.some(
      (skill) => skill.name === options.name || skill.qualifiedName === options.name,
    )
  ) {
    throw new Error(`Skill not found: ${options.name}`);
  }

  const skill = await discovery.skillPort.loadSkill({
    name: options.name,
    workingDirectory: discovery.workingDirectory,
  });

  return {
    diagnostics: outcome.diagnostics,
    skill,
  };
}

function createSkillDiscovery(options: ListOrvletSkillsOptions):
  | {
      enabled: false;
      workingDirectory: string;
    }
  | {
      enabled: true;
      skillPort: ReturnType<typeof createNodeSkillAdapter>;
      workingDirectory: string;
    } {
  const workingDirectory = resolve(options.workingDirectory ?? process.cwd());
  const configResult = createConfig({
    env: options.env,
    projectConfigPath: options.projectConfigPath,
    workingDirectory,
    skipProjectConfig: options.skipProjectConfig,
    skipUserConfig: options.skipUserConfig,
    userConfigPath: options.userConfigPath,
  });

  if (!configResult.config.features.skill || !configResult.config.skills.enabled) {
    return {
      enabled: false,
      workingDirectory,
    };
  }
  const pluginOutcome = resolveOrvletPlugins({
    configResult,
    env: options.env,
    logger: options.logger,
    projectConfigPath: options.projectConfigPath,
    skipUserConfig: options.skipUserConfig,
    userConfigPath: options.userConfigPath,
    workingDirectory,
  });

  return {
    enabled: true,
    skillPort: createNodeSkillAdapter({
      extraRoots: configResult.config.skills.roots,
      extraResolvedRoots: pluginOutcome.skillRoots,
      disabledPaths: collectDisabledPaths(configResult.config.skillOverrides),
    }),
    workingDirectory,
  };
}
