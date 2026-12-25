// Local Host side of Settings → Share my setup (specs/share-my-setup.md, "Host and Settings"). The
// Host names what can be shared, reads the chosen items itself and returns only the redacted plan,
// so the renderer previews every file without ever receiving a secret value.
import { lstat, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { type NativeMcpServerRecord, type OrvletProjectPermissionRules, type SkillSummary } from "@orvlet/shared";
import { ISetupShareService, type SetupShareItem, type SetupShareTarget } from "./setupShareContract.js";
import { buildOnboardingGuide, writeOnboardingGuide } from "./onboardingGuide.js";
import { planSetupShareExport, readSharedSetupPermissionRules, writeSetupShareExport, type SetupShareSelection } from "./setupShare.js";

export { ISetupShareService } from "./setupShareContract.js";
export type { SetupShareItem, SetupShareTarget } from "./setupShareContract.js";

const MAX_SKILL_FILES = 60;
const MAX_SKILL_DEPTH = 4;

export interface SetupShareSources {
  listSkills(target: SetupShareTarget): Promise<SkillSummary[]>;
  listMcpServers(target: SetupShareTarget): Promise<NativeMcpServerRecord[]>;
  getPermissionRules(target: SetupShareTarget): Promise<OrvletProjectPermissionRules | null>;
  /** Saved workflows of the project (names and descriptions only). */
  listWorkflows?(target: SetupShareTarget): Promise<Array<{ name: string; description?: string }>>;
  /** Aggregates from the project's local task history (the insights report); none when unavailable. */
  getUsage?(target: SetupShareTarget): Promise<{
    tasksAnalysed: number;
    commands: Array<{ command: string; runs: number }>;
    tools: Array<{ tool: string; calls: number }>;
  } | null>;
  home?: () => string;
}

async function readOptional(path: string): Promise<string | null> {
  try {
    const info = await lstat(path);
    return info.isFile() ? await readFile(path, "utf8") : null;
  } catch {
    return null;
  }
}

async function readHooks(path: string): Promise<Record<string, unknown> | null> {
  const raw = await readOptional(path);
  if (!raw) return null;
  try {
    const hooks = (JSON.parse(raw) as { hooks?: unknown }).hooks;
    return hooks && typeof hooks === "object" && !Array.isArray(hooks) && Object.keys(hooks).length > 0 ? (hooks as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Regular files of a skill folder (no links followed), relative paths. */
async function skillFiles(root: string): Promise<Array<{ path: string; content: string }>> {
  const files: Array<{ path: string; content: string }> = [];
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_SKILL_DEPTH || files.length >= MAX_SKILL_FILES) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= MAX_SKILL_FILES || entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.isFile()) files.push({ path: relative(root, full).split("\\").join("/"), content: await readFile(full, "utf8") });
    }
  }
  await walk(root, 0);
  return files;
}

function ruleText(rule: { toolName: string; ruleContent?: string }): string {
  return rule.ruleContent?.trim() ? `${rule.toolName}(${rule.ruleContent.trim()})` : rule.toolName;
}

export function createSetupShareService(sources: SetupShareSources): ISetupShareService {
  const home = sources.home ?? (() => process.env.HOME?.trim() || homedir());
  const paths = (target: SetupShareTarget) => ({
    projectInstructions: join(target.workspacePath, "AGENTS.md"),
    userInstructions: join(home(), ".orvlet", "AGENTS.md"),
    userHooks: join(home(), ".orvlet", "cli", "config.json"),
    projectHooks: join(target.workspacePath, ".orvlet", "config.json"),
  });
  const shareableSkills = async (target: SetupShareTarget) =>
    (await sources.listSkills(target)).filter((skill) => skill.scope === "user" || skill.scope === "workspace");
  const mcpId = (server: NativeMcpServerRecord) => `mcp:${server.scope}:${server.name}`;

  async function listItems(target: SetupShareTarget): Promise<SetupShareItem[]> {
    const where = paths(target);
    const items: SetupShareItem[] = [];
    if (await readOptional(where.projectInstructions)) items.push({ id: "instructions:project", kind: "instructions", label: "Project instructions", detail: "AGENTS.md" });
    if (await readOptional(where.userInstructions)) items.push({ id: "instructions:user", kind: "instructions", label: "Your instructions", detail: "~/.orvlet/AGENTS.md" });
    for (const skill of await shareableSkills(target)) {
      items.push({ id: `skill:${skill.id}`, kind: "skill", label: skill.name, detail: skill.scope === "user" ? "Your skill" : "Project skill" });
    }
    for (const server of await sources.listMcpServers(target).catch(() => [])) {
      items.push({ id: mcpId(server), kind: "mcp", label: server.name, detail: server.scope === "workspace" ? "Project MCP server" : "Your MCP server" });
    }
    if (await readHooks(where.userHooks)) items.push({ id: "hooks:user", kind: "hooks", label: "Your hooks" });
    if (await readHooks(where.projectHooks)) items.push({ id: "hooks:project", kind: "hooks", label: "Project hooks" });
    const rules = await sources.getPermissionRules(target).catch(() => null);
    const count = rules ? rules.allow.length + rules.ask.length + rules.deny.length : 0;
    if (count > 0) items.push({ id: "rules:project", kind: "permission-rules", label: "Project permission rules", detail: `${count} rules` });
    return items;
  }

  async function selection(params: SetupShareTarget & { itemIds: string[]; name: string; description?: string }): Promise<SetupShareSelection> {
    const chosen = new Set(params.itemIds);
    const where = paths(params);
    const result: SetupShareSelection = { name: params.name, ...(params.description ? { description: params.description } : {}) };
    const instructions: NonNullable<SetupShareSelection["instructions"]> = [];
    if (chosen.has("instructions:project")) instructions.push({ name: "project-agents", content: (await readOptional(where.projectInstructions)) ?? "" });
    if (chosen.has("instructions:user")) instructions.push({ name: "user-agents", content: (await readOptional(where.userInstructions)) ?? "" });
    if (instructions.length) result.instructions = instructions.filter((entry) => entry.content.trim());
    const skills = (await shareableSkills(params)).filter((skill) => chosen.has(`skill:${skill.id}`));
    if (skills.length) result.skills = await Promise.all(skills.map(async (skill) => ({ name: skill.name, files: await skillFiles(dirname(skill.path)) })));
    const servers = (await sources.listMcpServers(params).catch(() => [])).filter((server) => chosen.has(mcpId(server)));
    if (servers.length) result.mcpServers = Object.fromEntries(servers.map((server) => [server.name, server.config]));
    const hooks: Record<string, unknown[]> = {};
    for (const [id, path] of [["hooks:user", where.userHooks], ["hooks:project", where.projectHooks]] as const) {
      if (!chosen.has(id)) continue;
      for (const [event, entries] of Object.entries((await readHooks(path)) ?? {})) {
        hooks[event] = [...(hooks[event] ?? []), ...(Array.isArray(entries) ? entries : [])];
      }
    }
    if (Object.keys(hooks).length) result.hooks = { hooks };
    if (chosen.has("rules:project")) {
      const rules = await sources.getPermissionRules(params);
      if (rules) result.permissionRules = { allow: rules.allow.map(ruleText), ask: rules.ask.map(ruleText), deny: rules.deny.map(ruleText) };
    }
    return result;
  }

  return {
    listItems,
    async plan(params) {
      return planSetupShareExport(await selection(params));
    },
    async write(params) {
      if (!params.destination?.trim()) throw new Error("Choose a folder to export into.");
      return writeSetupShareExport(planSetupShareExport(await selection(params)), params.destination);
    },
    async buildOnboardingGuide(target) {
      const where = paths(target);
      const [instructions, skills, servers, workflows, rules, usage, userHooks, projectHooks] = await Promise.all([
        readOptional(where.projectInstructions),
        shareableSkills(target).catch(() => []),
        sources.listMcpServers(target).catch(() => []),
        sources.listWorkflows?.(target).catch(() => []) ?? Promise.resolve([]),
        sources.getPermissionRules(target).catch(() => null),
        sources.getUsage?.(target).catch(() => null) ?? Promise.resolve(null),
        readHooks(where.userHooks),
        readHooks(where.projectHooks),
      ]);
      return buildOnboardingGuide({
        projectName: basename(target.workspacePath),
        ...(instructions ? { instructions } : {}),
        skills: skills.map((skill) => ({ name: skill.name, description: skill.description })),
        workflows: workflows ?? [],
        mcpServers: servers.map((server) => server.name),
        hookEvents: [...Object.keys(userHooks ?? {}), ...Object.keys(projectHooks ?? {})],
        ...(rules ? { permissionRuleCounts: { allow: rules.allow.length, ask: rules.ask.length, deny: rules.deny.length } } : {}),
        ...(usage ? { usage } : {}),
      });
    },
    writeOnboardingGuide(params) {
      return writeOnboardingGuide(params);
    },
    async readSharedRules(params) {
      return readSharedSetupPermissionRules(params.pluginRoot);
    },
  };
}
