// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Installed shared agents (specs/shared-agent-bundles.md, "Installing", "Per-user credentials",
// "Updates, suspension and removal"). The installed definition is an ordinary user agent profile;
// credentials are written only to this user's own MCP configuration.
import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { mcpConfigLocation, readScopeServers, resolveHome, writeScopeServer, type McpServerEntry } from "../mcp-config/config-files.js";
import { validateMcpEntry } from "../mcp-config/parse.js";
import { storageRoot } from "../domain-workspace/os-cipher.js";
import { DomainError, readJsonFile, sha256Text, writeJsonFile, writePrivateFile } from "../domain-workspace/store.js";
import { compareVersions, scopeWidens, verifyBundle, type AgentBundle, type BundleManifest, type ServerRequirement } from "./bundle.js";
import { openPinnedCatalog, readCatalog, readTrusted, scanCatalog, suspensionOf, writeTrusted, type Catalog, type CatalogEntry } from "./catalog.js";
import { bundleStateDir } from "./identity.js";

export interface InstalledAgent {
  name: string;
  version: string;
  publisher: string;
  manifestDigest: string;
  catalog: string | null;
  catalogOwner: string | null;
  catalogSequence: number;
  statusSequence: number;
  fileSha256: string;
  state: "active" | "suspended";
  installedAt: string;
  /** The verified manifest, kept so updates can be compared and credentials checked offline. */
  manifest: BundleManifest;
}
interface InstalledFile {
  version: 1;
  agents: InstalledAgent[];
}

const installedPath = (env: NodeJS.ProcessEnv) => join(bundleStateDir(env), "installed.json");
export const agentsDir = (env: NodeJS.ProcessEnv) => join(storageRoot(env), "agents");
const profilePath = (env: NodeJS.ProcessEnv, name: string) => join(agentsDir(env), `${name}.md`);
const suspendedPath = (env: NodeJS.ProcessEnv, name: string) => join(bundleStateDir(env), "suspended", `${name}.md`);

export async function readInstalled(env: NodeJS.ProcessEnv): Promise<InstalledFile> {
  return await readJsonFile<InstalledFile>(installedPath(env), () => ({ version: 1, agents: [] }));
}
async function writeInstalled(env: NodeJS.ProcessEnv, file: InstalledFile): Promise<void> {
  await writeJsonFile(installedPath(env), file);
}

async function fileSha(path: string): Promise<string | null> {
  try {
    return sha256Text(await readFile(path));
  } catch {
    return null;
  }
}

export interface InstallSource {
  bundle: AgentBundle;
  catalog: string | null;
  catalogDoc: Catalog | null;
  entry: CatalogEntry | null;
}

/** Resolves a direct bundle file (with `--trust`) or a catalog entry (pinned owner, member signer). */
export async function resolveInstallSource(input: { env: NodeJS.ProcessEnv; file?: string; catalog?: string; name?: string; version?: string; trust?: string; owner?: string }): Promise<InstallSource> {
  if (input.file) {
    const bundle = verifyBundle(await readFile(input.file).catch(() => {
      throw new DomainError("not_found", `${input.file} could not be read.`);
    }));
    const trusted = await readTrusted(input.env);
    const fp = bundle.signature.fingerprint;
    if (!trusted.publishers.some((p) => p.fingerprint === fp)) {
      if (input.trust !== fp) {
        throw new DomainError("refused", `This bundle is signed by ${fp}, a key you have not trusted. Check the fingerprint with the publisher, then repeat with --trust ${fp}.`);
      }
      trusted.publishers.push({ fingerprint: fp, acceptedAt: new Date().toISOString() });
      await writeTrusted(input.env, trusted);
    }
    return { bundle, catalog: null, catalogDoc: null, entry: null };
  }
  if (!input.catalog || !input.name) throw new DomainError("invalid_input", "install needs a bundle file, or --catalog <dir> and an agent name.");
  const catalogDoc = await openPinnedCatalog(input.env, input.catalog, input.owner);
  const entry = (await scanCatalog(input.catalog, catalogDoc)).find((e) => e.name === input.name);
  if (!entry || entry.versions.length === 0) throw new DomainError("not_found", `The catalog has no valid agent ${input.name}.`);
  const chosen = input.version ? entry.versions.find((v) => v.version === input.version) : entry.versions.at(-1);
  if (!chosen) throw new DomainError("not_found", `The catalog has no valid version ${input.version} of ${input.name}.`);
  return { bundle: chosen.bundle, catalog: input.catalog, catalogDoc, entry };
}

export async function installAgent(env: NodeJS.ProcessEnv, source: InstallSource): Promise<InstalledAgent> {
  const m = source.bundle.manifest;
  if (source.entry) {
    const s = suspensionOf(source.entry, m.version);
    if (s) throw new DomainError("refused", `${m.name} ${m.version} is suspended in this catalog: ${s.reason || "no reason given"}.`);
  }
  const installed = await readInstalled(env);
  const previous = installed.agents.find((a) => a.name === m.name);
  const target = profilePath(env, m.name);
  if (previous) {
    if (previous.publisher !== source.bundle.signature.fingerprint && previous.catalogOwner !== source.bundle.signature.fingerprint) {
      throw new DomainError("refused", `${m.name} is installed from another publisher (${previous.publisher}). Remove it first.`);
    }
    if (compareVersions(m.version, previous.version) <= 0) throw new DomainError("refused", `${m.name} ${previous.version} is installed; ${m.version} is not newer.`);
    if (previous.state === "active" && (await fileSha(target)) !== previous.fileSha256) {
      throw new DomainError("refused", `${target} was edited after it was installed; it was not replaced.`);
    }
  } else if (await stat(target).then(() => true, () => false)) {
    throw new DomainError("refused", `${target} already exists and was not installed from a bundle; it was not replaced.`);
  }
  await writePrivateFile(target, m.profile);
  await rm(suspendedPath(env, m.name), { force: true });
  const record: InstalledAgent = {
    name: m.name,
    version: m.version,
    publisher: source.bundle.signature.fingerprint,
    manifestDigest: source.bundle.signature.digest,
    catalog: source.catalog,
    catalogOwner: source.catalogDoc?.manifest.owner ?? null,
    catalogSequence: source.catalogDoc?.manifest.sequence ?? 0,
    statusSequence: source.entry?.statusSequence ?? 0,
    fileSha256: sha256Text(m.profile),
    state: "active",
    installedAt: new Date().toISOString(),
    manifest: m,
  };
  installed.agents = [...installed.agents.filter((a) => a.name !== m.name), record];
  await writeInstalled(env, installed);
  return record;
}

export async function findInstalled(env: NodeJS.ProcessEnv, name: string): Promise<InstalledAgent> {
  const agent = (await readInstalled(env)).agents.find((a) => a.name === name);
  if (!agent) throw new DomainError("not_found", `No shared agent named ${name} is installed.`);
  return agent;
}

// ---- Credentials ----

export interface CredentialStatus {
  server: string;
  state: "ready" | "missing" | "differs" | "incomplete";
  missing: string[];
  needs: string[];
}

function entryMatches(requirement: ServerRequirement, entry: McpServerEntry): boolean {
  if (requirement.type === "stdio") {
    return entry.command === requirement.command && JSON.stringify((entry.args as unknown[] | undefined) ?? []) === JSON.stringify(requirement.args ?? []);
  }
  return entry.url === requirement.url;
}

export async function credentialStatus(env: NodeJS.ProcessEnv, cwd: string, manifest: BundleManifest): Promise<CredentialStatus[]> {
  const servers = await readScopeServers(mcpConfigLocation("user", resolveHome(env), cwd));
  return manifest.requires.mcpServers.map((req) => {
    const needs = req.credentials.map((c) => c.name);
    const record = servers.find((s) => s.name === req.name);
    if (!record) return { server: req.name, state: "missing", missing: needs, needs };
    if (!entryMatches(req, record.entry)) return { server: req.name, state: "differs", missing: [], needs };
    const values = (req.type === "stdio" ? record.entry.env : record.entry.headers) as Record<string, unknown> | undefined;
    const missing = needs.filter((n) => typeof values?.[n] !== "string" || (values[n] as string).length === 0);
    return { server: req.name, state: missing.length ? "incomplete" : "ready", missing, needs };
  });
}

export async function bindCredentials(input: { env: NodeJS.ProcessEnv; cwd: string; name: string; server: string; values: Record<string, string>; replace: boolean }): Promise<void> {
  const agent = await findInstalled(input.env, input.name);
  const req = agent.manifest.requires.mcpServers.find((s) => s.name === input.server);
  if (!req) throw new DomainError("invalid_input", `${input.name} does not use an MCP server named ${input.server}.`);
  const declared = req.credentials.map((c) => c.name);
  const extra = Object.keys(input.values).filter((k) => !declared.includes(k));
  if (extra.length) throw new DomainError("refused", `The bundle does not declare ${extra.join(", ")} for ${input.server}; only ${declared.join(", ") || "no credentials"} can be set.`);
  const location = mcpConfigLocation("user", resolveHome(input.env), input.cwd);
  const existing = (await readScopeServers(location)).find((s) => s.name === input.server && !s.fromAgentsFile);
  if (existing && !entryMatches(req, existing.entry) && !input.replace) {
    throw new DomainError("refused", `You already have an MCP server named ${input.server} with a different ${req.type === "stdio" ? "command" : "URL"}. Repeat with --replace to use the bundle's.`);
  }
  const previousValues = (existing && entryMatches(req, existing.entry) ? (req.type === "stdio" ? existing.entry.env : existing.entry.headers) : undefined) as Record<string, string> | undefined;
  const values = { ...previousValues, ...input.values };
  const missing = declared.filter((n) => !values[n]);
  if (missing.length) throw new DomainError("invalid_input", `Give ${missing.map((n) => (req.type === "stdio" ? `--env ${n}=…` : `--header "${n}: …"`)).join(" and ")}.`);
  const entry: McpServerEntry =
    req.type === "stdio"
      ? { type: "stdio", command: req.command, ...(req.args?.length ? { args: req.args } : {}), ...(declared.length ? { env: values } : {}) }
      : { type: req.type, url: req.url, ...(declared.length ? { headers: values } : {}) };
  try {
    validateMcpEntry(input.server, entry);
  } catch (error) {
    throw new DomainError("invalid_input", error instanceof Error ? error.message : String(error));
  }
  await writeScopeServer(location, input.server, entry);
}

// ---- Check, update, remove ----

export interface CheckResult {
  name: string;
  installed: string;
  state: "current" | "update available" | "suspended" | "reinstated" | "publisher removed" | "catalog unavailable" | "catalog replaced" | "direct file";
  latest?: string;
  widens?: string[];
  reason?: string;
  editedLocally: boolean;
  /** The catalog's status sequence for the agent when it was read. */
  statusSequence?: number;
}

export async function checkAgents(env: NodeJS.ProcessEnv): Promise<CheckResult[]> {
  const installed = await readInstalled(env);
  const results: CheckResult[] = [];
  const scans = new Map<string, { catalog: Catalog; entries: CatalogEntry[] } | Error>();
  for (const agent of installed.agents) {
    const path = agent.state === "active" ? profilePath(env, agent.name) : suspendedPath(env, agent.name);
    const editedLocally = (await fileSha(path)) !== agent.fileSha256;
    const base: Omit<CheckResult, "state"> = { name: agent.name, installed: agent.version, editedLocally };
    if (!agent.catalog) {
      results.push({ ...base, state: "direct file" });
      continue;
    }
    if (!scans.has(agent.catalog)) {
      try {
        const catalog = await readCatalog(agent.catalog);
        scans.set(agent.catalog, { catalog, entries: await scanCatalog(agent.catalog, catalog) });
      } catch (error) {
        scans.set(agent.catalog, error instanceof Error ? error : new Error(String(error)));
      }
    }
    const scan = scans.get(agent.catalog)!;
    if (scan instanceof Error) {
      results.push({ ...base, state: scan.message.includes("not an agent catalog") || scan.message.includes("could not") ? "catalog unavailable" : "catalog replaced", reason: scan.message });
      continue;
    }
    if (scan.catalog.manifest.owner !== agent.catalogOwner || scan.catalog.manifest.sequence < agent.catalogSequence) {
      results.push({ ...base, state: "catalog replaced", reason: "the owner key changed or the member list went back to an older version" });
      continue;
    }
    if (!scan.catalog.manifest.members.some((m) => m.fingerprint === agent.publisher)) {
      results.push({ ...base, state: "publisher removed", reason: "the publisher is no longer a member of the catalog" });
      continue;
    }
    const entry = scan.entries.find((e) => e.name === agent.name);
    if (!entry || entry.statusSequence < agent.statusSequence) {
      results.push({ ...base, state: "catalog replaced", reason: "the agent's status record went back to an older version or disappeared" });
      continue;
    }
    base.statusSequence = entry.statusSequence;
    const suspended = suspensionOf(entry, agent.version);
    const latest = entry.versions.at(-1);
    if (latest && compareVersions(latest.version, agent.version) > 0 && !suspensionOf(entry, latest.version)) {
      results.push({ ...base, state: "update available", latest: latest.version, widens: scopeWidens(agent.manifest, latest.bundle.manifest), ...(suspended ? { reason: `installed version suspended: ${suspended.reason}` } : {}) });
    } else if (suspended) {
      results.push({ ...base, state: "suspended", reason: suspended.reason || "no reason given" });
    } else if (agent.state === "suspended") {
      results.push({ ...base, state: "reinstated" });
    } else results.push({ ...base, state: "current" });
  }
  return results;
}

async function moveProfile(from: string, to: string): Promise<void> {
  await mkdir(join(to, ".."), { recursive: true, mode: 0o700 });
  await rename(from, to);
}

export interface UpdateOutcome {
  name: string;
  action: "updated" | "suspended" | "reinstated" | "unchanged" | "needs --accept-scope" | "kept local edits";
  version: string;
  detail?: string;
}

export async function updateAgents(env: NodeJS.ProcessEnv, names: readonly string[], acceptScope: boolean): Promise<UpdateOutcome[]> {
  const checks = (await checkAgents(env)).filter((c) => names.length === 0 || names.includes(c.name));
  const outcomes: UpdateOutcome[] = [];
  for (const check of checks) {
    const installed = await readInstalled(env);
    const agent = installed.agents.find((a) => a.name === check.name)!;
    const setState = async (state: InstalledAgent["state"]) => {
      if (state === "suspended") await moveProfile(profilePath(env, agent.name), suspendedPath(env, agent.name));
      else await moveProfile(suspendedPath(env, agent.name), profilePath(env, agent.name));
      agent.state = state;
      agent.statusSequence = check.statusSequence ?? agent.statusSequence;
      await writeInstalled(env, installed);
    };
    if (check.state === "update available") {
      if (check.widens?.length && !acceptScope) {
        outcomes.push({ name: check.name, action: "needs --accept-scope", version: agent.version, detail: `${check.latest} adds ${check.widens.join(", ")}` });
        // The installed version may itself be suspended; that still takes effect.
        if (check.reason && agent.state === "active") {
          await setState("suspended");
          outcomes.push({ name: check.name, action: "suspended", version: agent.version, detail: check.reason });
        }
      } else if (check.editedLocally) {
        outcomes.push({ name: check.name, action: "kept local edits", version: agent.version });
      } else {
        const catalog = await openPinnedCatalog(env, agent.catalog!);
        const entry = (await scanCatalog(agent.catalog!, catalog)).find((e) => e.name === check.name)!;
        const latest = entry.versions.at(-1)!;
        await installAgent(env, { bundle: latest.bundle, catalog: agent.catalog, catalogDoc: catalog, entry });
        outcomes.push({ name: check.name, action: "updated", version: latest.version, detail: `from ${agent.version}` });
      }
    } else if ((check.state === "suspended" || check.state === "publisher removed") && agent.state === "active") {
      await setState("suspended");
      outcomes.push({ name: check.name, action: "suspended", version: agent.version, detail: check.reason });
    } else if (check.state === "reinstated" && agent.state === "suspended") {
      await setState("active");
      outcomes.push({ name: check.name, action: "reinstated", version: agent.version });
    } else {
      outcomes.push({ name: check.name, action: "unchanged", version: agent.version, detail: check.state });
    }
  }
  return outcomes;
}

export async function removeAgent(env: NodeJS.ProcessEnv, name: string): Promise<{ deleted: boolean; path: string }> {
  const installed = await readInstalled(env);
  const agent = installed.agents.find((a) => a.name === name);
  if (!agent) throw new DomainError("not_found", `No shared agent named ${name} is installed.`);
  const path = agent.state === "active" ? profilePath(env, name) : suspendedPath(env, name);
  const unchanged = (await fileSha(path)) === agent.fileSha256;
  if (unchanged) await rm(path, { force: true });
  installed.agents = installed.agents.filter((a) => a.name !== name);
  await writeInstalled(env, installed);
  return { deleted: unchanged, path };
}
