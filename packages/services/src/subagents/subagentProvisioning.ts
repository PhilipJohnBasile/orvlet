/**
 * Agent provisioning (specs/agent-profiles.md, "Agent provisioning manifest"): export, plan, apply,
 * activate and revoke on top of the user's agent profile files. Only user profile files are written,
 * through the service's own create/update/delete (so revisions are kept). Imported profiles stay
 * inactive until the user activates each one. Credentials are never read, written or deleted here;
 * provider references are only resolved against the provider configuration of this Host.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  AGENT_PROVISIONING_FORMAT,
  canonicalProvisionedProfile,
  createAgentStateId,
  isReservedAgentName,
  parseAgentProvisioningManifest,
  planAgentProvisioningImport,
  provisioningEntryToConfig,
  serializeAgentProvisioningManifest,
  type AgentProvisioningEntry,
  type AgentProvisioningPlanEntry,
  type AgentProvisioningResolution,
  type AgentSummary,
  type OrvletProvider,
  type ProviderReferenceStatus,
  type ProviderReferenceView,
  type SubAgentConfig,
} from "@orvlet/shared";
import { atomicWriteText } from "#src/fs/atomicFileUtils.js";
import type { ISubagentsService } from "./subagents.js";
import { parseSubagentMarkdown, serializeSubagentMarkdown } from "./subagentMarkdown.js";
import { normalizeSubagentModelSelection } from "./subagentModelSelection.js";
import { resolveOrvletStorageRoot, type SubagentStorageOptions } from "./subagentStorage.js";

const RESERVED_NAMES = ["general-purpose", "Explore", "Research", "Review", "Debug"];
const MAX_NAME_LENGTH = 50;

/** How the Host that owns provider configuration sees each referenced provider id. */
export type ProviderReferenceResolver = (providers: readonly string[]) => Promise<Readonly<Record<string, ProviderReferenceStatus>>>;

interface ProvenanceRecord {
  /** Stable local identity of the profile. */
  id: string;
  /** The manifest's organization label (unverified) when the profile was imported. */
  organization?: string;
  references: string[];
  imported: boolean;
  /** Imported or replaced from a manifest and not yet activated by the user. */
  pendingActivation?: boolean;
}

interface ProvenanceFile {
  version: 2;
  /** Lower-case profile name to its record. */
  profiles: Record<string, ProvenanceRecord>;
}

export interface AgentProvisioningPlanResult {
  organization: string;
  plan: AgentProvisioningPlanEntry[];
}
export type AgentProvisioningOutcome =
  | "created"
  | "replaced"
  | "kept-both"
  | "skipped"
  | "unchanged"
  | "duplicate"
  | "invalid"
  | "failed";
export interface AgentProvisioningApplyResult {
  organization: string;
  results: { name: string; outcome: AgentProvisioningOutcome; savedAs?: string; reason?: string; needsSetup: string[] }[];
}
export interface AgentProvisioningRevokeResult {
  results: { name: string; outcome: "removed" | "kept-modified" | "kept-not-provisioned" | "absent" | "invalid"; reason?: string }[];
}
export interface ProvisionedAgentView {
  name: string;
  id: string;
  /** The manifest's organization label; not verified by anyone. */
  organization?: string;
  active: boolean;
  pendingActivation: boolean;
  references: ProviderReferenceView[];
  /** The profile as it is stored now, for inspection before activation. */
  profile: AgentProvisioningEntry;
}

export interface AgentProvisioningController {
  exportManifest(params: { organizationName: string }): Promise<{ text: string; count: number }>;
  plan(params: { text: string }): Promise<AgentProvisioningPlanResult>;
  apply(params: {
    text: string;
    resolutions?: Record<string, AgentProvisioningResolution>;
    provider: OrvletProvider;
  }): Promise<AgentProvisioningApplyResult>;
  revoke(params: { text: string }): Promise<AgentProvisioningRevokeResult>;
  list(): Promise<{ agents: ProvisionedAgentView[] }>;
  activate(params: { name: string }): Promise<{ agents: ProvisionedAgentView[] }>;
}

function toConfig(agent: AgentSummary): SubAgentConfig {
  return {
    name: agent.name,
    description: agent.description,
    systemPrompt: agent.systemPrompt,
    ...(agent.color ? { color: agent.color } : {}),
    ...(agent.tools ? { tools: agent.tools } : {}),
    ...(agent.disallowedTools ? { disallowedTools: agent.disallowedTools } : {}),
    ...(agent.skills ? { skills: agent.skills } : {}),
    ...(agent.promptProfile ? { promptProfile: agent.promptProfile } : {}),
    ...(agent.defaultPermissionMode ? { defaultPermissionMode: agent.defaultPermissionMode } : {}),
    ...(agent.permissionMode ? { permissionMode: agent.permissionMode } : {}),
    ...(agent.maxTurns ? { maxTurns: agent.maxTurns } : {}),
    ...(agent.memory ? { memory: agent.memory } : {}),
    ...(agent.modelSelection ? { modelSelection: agent.modelSelection } : {}),
    ...(agent.generationDefaults ? { generationDefaults: agent.generationDefaults } : {}),
  };
}

/** The config the service would write for an entry (same trimming and model normalization). */
function storedConfig(entry: AgentProvisioningEntry): SubAgentConfig {
  const config = provisioningEntryToConfig(entry);
  return {
    ...config,
    name: config.name.trim(),
    description: config.description.trim(),
    systemPrompt: config.systemPrompt.trim(),
    modelSelection: normalizeSubagentModelSelection(config.modelSelection),
  };
}

/** A reason when the profile file format would not give the entry back exactly. */
function storageProblem(entry: AgentProvisioningEntry): string | undefined {
  const parsed = parseSubagentMarkdown({ content: serializeSubagentMarkdown(storedConfig(entry)), path: "/check.md", scope: "user" });
  if (!parsed.agent) return "This entry cannot be stored as a profile file.";
  return canonicalProvisionedProfile(toConfig(parsed.agent)) === canonicalProvisionedProfile(entry)
    ? undefined
    : "This entry cannot be stored exactly in a profile file; a value would change on the way back.";
}

export function createAgentProvisioningController(
  service: Pick<ISubagentsService, "list" | "createAgent" | "updateAgent" | "deleteAgent" | "setEnabled">,
  storage: SubagentStorageOptions,
  resolveReferences?: ProviderReferenceResolver,
): AgentProvisioningController {
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run);
    queue = next.catch(() => undefined);
    return next;
  };
  const provenancePath = async () => join(await resolveOrvletStorageRoot(storage), "agent-provisioning.json");
  const readProvenance = async (): Promise<ProvenanceFile> => {
    try {
      const parsed = JSON.parse(await readFile(await provenancePath(), "utf8")) as { version?: number; profiles?: Record<string, Partial<ProvenanceRecord>> };
      const profiles: Record<string, ProvenanceRecord> = {};
      for (const [name, record] of Object.entries(parsed.profiles ?? {})) {
        if (!record || typeof record !== "object") continue;
        profiles[name] = {
          id: typeof record.id === "string" ? record.id : randomUUID(),
          ...(typeof record.organization === "string" ? { organization: record.organization } : {}),
          references: Array.isArray(record.references) ? record.references.filter((value): value is string => typeof value === "string") : [],
          // Version 1 recorded imported profiles only.
          imported: parsed.version === 1 ? true : record.imported === true,
          ...(record.pendingActivation === true ? { pendingActivation: true } : {}),
        };
      }
      return { version: 2, profiles };
    } catch {
      return { version: 2, profiles: {} };
    }
  };
  const writeProvenance = async (value: ProvenanceFile) => {
    const path = await provenancePath();
    await mkdir(dirname(path), { recursive: true });
    await atomicWriteText(path, JSON.stringify(value, null, 2));
  };
  const userProfiles = async (): Promise<AgentSummary[]> => {
    const listed = await service.list({ workspacePath: "", mode: "settingsUserOnly" });
    if (!listed.capability.userScopeAvailable) throw new Error("Agent provisioning is available in the desktop app.");
    return listed.userAgents.filter((agent) => agent.source === "user" && agent.scope === "user");
  };
  const statuses = async (providers: readonly string[]): Promise<Readonly<Record<string, ProviderReferenceStatus>>> => {
    const unique = [...new Set(providers)];
    if (!resolveReferences || unique.length === 0) return {};
    try {
      return await resolveReferences(unique);
    } catch {
      return {};
    }
  };
  const planFor = async (text: string, profiles: AgentSummary[], provenance: ProvenanceFile) => {
    const parsed = parseAgentProvisioningManifest(text);
    const resolved = await statuses(parsed.entries.flatMap((entry) => (entry.credentialReferences ?? []).map((ref) => ref.provider)));
    const identities = new Map(Object.entries(provenance.profiles).map(([name, record]) => [record.id, name]));
    const plan = planAgentProvisioningImport({
      parsed,
      existing: new Map(profiles.map((agent) => [agent.name.toLowerCase(), toConfig(agent)])),
      reservedNames: RESERVED_NAMES,
      identities,
      referenceStatus: (provider) => resolved[provider] ?? "unverified",
      storageProblem,
    });
    return { parsed, plan };
  };
  const views = async (profiles: AgentSummary[], provenance: ProvenanceFile): Promise<ProvisionedAgentView[]> => {
    const resolved = await statuses(Object.values(provenance.profiles).flatMap((record) => record.references));
    const out: ProvisionedAgentView[] = [];
    for (const agent of profiles) {
      const record = provenance.profiles[agent.name.toLowerCase()];
      if (!record?.imported) continue;
      out.push({
        name: agent.name,
        id: record.id,
        ...(record.organization ? { organization: record.organization } : {}),
        active: agent.enabled,
        pendingActivation: record.pendingActivation === true,
        references: record.references.map((provider) => ({ provider, status: resolved[provider] ?? "unverified" })),
        profile: { ...(toConfig(agent) as AgentProvisioningEntry), id: record.id, ...(record.references.length ? { credentialReferences: record.references.map((provider) => ({ provider })) } : {}) },
      });
    }
    return out.sort((left, right) => left.name.localeCompare(right.name));
  };

  return {
    exportManifest: ({ organizationName }) =>
      serial(async () => {
        const provenance = await readProvenance();
        let assigned = false;
        const agents = (await userProfiles()).map((agent) => {
          const key = agent.name.toLowerCase();
          let record = provenance.profiles[key];
          if (!record) {
            // A stable local identity, kept for later exports of the same profile.
            record = { id: randomUUID(), references: [], imported: false };
            provenance.profiles[key] = record;
            assigned = true;
          }
          const next: Record<string, unknown> = { id: record.id, ...toConfig(agent) };
          if (record.references.length > 0) next.credentialReferences = record.references.map((provider) => ({ provider }));
          // Only narrowing fields travel: a hand-written `auto`, `edit` or `full` is not exported.
          if (next.permissionMode !== "plan") delete next.permissionMode;
          if (next.defaultPermissionMode !== "ask") delete next.defaultPermissionMode;
          return next as unknown as AgentProvisioningEntry;
        });
        if (assigned) await writeProvenance(provenance);
        const text = serializeAgentProvisioningManifest({
          format: AGENT_PROVISIONING_FORMAT,
          version: 1,
          organization: { name: organizationName.trim() || "Local agents" },
          agents,
        });
        return { text, count: agents.length };
      }),

    plan: ({ text }) =>
      serial(async () => {
        const { parsed, plan } = await planFor(text, await userProfiles(), await readProvenance());
        return { organization: parsed.organization.name, plan };
      }),

    apply: ({ text, resolutions, provider }) =>
      serial(async () => {
        let profiles = await userProfiles();
        const provenance = await readProvenance();
        const { parsed, plan } = await planFor(text, profiles, provenance);
        const results: AgentProvisioningApplyResult["results"] = [];
        for (const item of plan) {
          if (item.action === "invalid" || item.action === "duplicate") {
            results.push({ name: item.name, outcome: item.action, ...(item.reason ? { reason: item.reason } : {}), needsSetup: [] });
          }
        }
        // Names the manifest itself creates are kept free for it.
        const manifestNames = new Set(parsed.entries.map((entry) => entry.name.toLowerCase()));
        const freeCopyName = (base: string): string | undefined => {
          const taken = new Set([...profiles.map((agent) => agent.name.toLowerCase()), ...manifestNames]);
          for (let n = 1; n < 1_000; n += 1) {
            const suffix = n === 1 ? "-imported" : `-imported-${n}`;
            const candidate = `${base.slice(0, MAX_NAME_LENGTH - suffix.length)}${suffix}`;
            if (!taken.has(candidate.toLowerCase()) && !isReservedAgentName(candidate, RESERVED_NAMES)) return candidate;
          }
          return undefined;
        };
        // Written before the profile file exists, so a new or replaced profile is never active
        // without the user's explicit activation; provenance is saved after every step.
        const writeInactive = async (name: string, entry: AgentProvisioningEntry, references: string[]) => {
          await service.setEnabled({ agentId: createAgentStateId({ name, scope: "user", source: "user" }), enabled: false });
          const key = name.toLowerCase();
          const previous = provenance.profiles[key];
          provenance.profiles[key] = {
            id: previous?.id ?? (entry.id && !Object.values(provenance.profiles).some((record) => record.id === entry.id) ? entry.id : randomUUID()),
            organization: parsed.organization.name,
            references,
            imported: true,
            pendingActivation: true,
          };
          await writeProvenance(provenance);
        };
        const done = new Set<string>();
        for (const entry of parsed.entries) {
          const key = entry.name.toLowerCase();
          const item = plan.find((candidate) => candidate.entry === entry);
          if (!item || item.action === "invalid" || item.action === "duplicate" || done.has(key)) continue;
          done.add(key);
          const config = storedConfig(entry);
          const references = (entry.credentialReferences ?? []).map((ref) => ref.provider);
          try {
            if (item.action === "unchanged") {
              results.push({ name: entry.name, outcome: "unchanged", needsSetup: item.needsSetup });
            } else if (item.action === "create") {
              await writeInactive(entry.name, entry, references);
              await service.createAgent({ config, provider, scope: "user" });
              results.push({ name: entry.name, outcome: "created", needsSetup: item.needsSetup });
            } else {
              const choice = resolutions?.[entry.name] ?? "skip";
              const current = profiles.find((agent) => agent.name.toLowerCase() === key);
              if (choice === "replace" && current) {
                await writeInactive(entry.name, entry, references);
                await service.updateAgent({ agentId: current.id, config, oldFilePath: current.path, provider, scope: "user" });
                results.push({ name: entry.name, outcome: "replaced", needsSetup: item.needsSetup });
              } else if (choice === "keep-both") {
                const copy = freeCopyName(entry.name);
                if (!copy) throw new Error("No free name for a copy.");
                await writeInactive(copy, { ...entry, id: undefined } as AgentProvisioningEntry, references);
                await service.createAgent({ config: { ...config, name: copy }, provider, scope: "user" });
                results.push({ name: entry.name, outcome: "kept-both", savedAs: copy, needsSetup: item.needsSetup });
              } else {
                results.push({ name: entry.name, outcome: "skipped", ...(item.reason ? { reason: item.reason } : {}), needsSetup: item.needsSetup });
              }
            }
          } catch (error) {
            results.push({ name: entry.name, outcome: "failed", reason: error instanceof Error ? error.message : String(error), needsSetup: item.needsSetup });
          }
          profiles = await userProfiles();
        }
        return { organization: parsed.organization.name, results };
      }),

    revoke: ({ text }) =>
      serial(async () => {
        const parsed = parseAgentProvisioningManifest(text);
        const profiles = await userProfiles();
        const provenance = await readProvenance();
        const results: AgentProvisioningRevokeResult["results"] = parsed.invalid.map((item) => ({
          name: item.name ?? `#${item.index + 1}`,
          outcome: "invalid" as const,
          reason: item.message,
        }));
        for (const entry of parsed.entries) {
          const key = entry.name.toLowerCase();
          const current = profiles.find((agent) => agent.name.toLowerCase() === key);
          const record = provenance.profiles[key];
          if (!current) {
            results.push({ name: entry.name, outcome: "absent" });
            continue;
          }
          // Only a profile this manifest provisioned: imported, with the same organization label
          // and, when the entry names one, the same local identity.
          if (!record?.imported || record.organization !== parsed.organization.name || (entry.id !== undefined && entry.id !== record.id)) {
            results.push({ name: entry.name, outcome: "kept-not-provisioned", reason: "This profile was not provisioned by this manifest, so it was kept." });
            continue;
          }
          if (canonicalProvisionedProfile(toConfig(current)) !== canonicalProvisionedProfile(entry)) {
            results.push({ name: entry.name, outcome: "kept-modified", reason: "The profile differs from the manifest (edited locally), so it was kept." });
            continue;
          }
          await service.deleteAgent({ agentId: current.id, filePath: current.path });
          delete provenance.profiles[key];
          await writeProvenance(provenance);
          results.push({ name: entry.name, outcome: "removed" });
        }
        return { results };
      }),

    list: () => serial(async () => ({ agents: await views(await userProfiles(), await readProvenance()) })),

    activate: ({ name }) =>
      serial(async () => {
        const key = name.trim().toLowerCase();
        const provenance = await readProvenance();
        const record = provenance.profiles[key];
        const current = (await userProfiles()).find((agent) => agent.name.toLowerCase() === key);
        if (!record?.imported || !current) throw new Error("This profile was not imported from a manifest.");
        await service.setEnabled({ agentId: current.id, enabled: true });
        provenance.profiles[key] = { ...record, pendingActivation: false };
        await writeProvenance(provenance);
        return { agents: await views(await userProfiles(), provenance) };
      }),
  };
}
