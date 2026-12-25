// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Shared catalog folders (specs/shared-agent-bundles.md, "Shared catalog folder"): a signed member
// list with owner and publisher roles, signed bundles per name and version, signed suspension
// records and signed feedback. Everything read from the folder is verified; nothing is trusted by path.
import { createPublicKey } from "node:crypto";
import { mkdir, open, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { redactSecretText } from "@orvlet/shared/secret-text-redaction";
import { DomainError, readJsonFile, writeJsonFile } from "../domain-workspace/store.js";
import { compareVersions, NAME_PATTERN, verifyBundle, type AgentBundle, type BundleManifest } from "./bundle.js";
import { bundleStateDir, fingerprintOf, signDocument, verifyDocument, type Identity, type SignatureBlock } from "./identity.js";

const CATALOG_PURPOSE = "orvlet-agent-catalog:v1";
const STATUS_PURPOSE = "orvlet-agent-status:v1";
const FEEDBACK_PURPOSE = "orvlet-agent-feedback:v1";
export const CATALOG_FILE = "orvlet-agent-catalog.json";
const MAX_DOC = 256 * 1024;
const MAX_FEEDBACK = 16 * 1024;
const MAX_VERSIONS = 500;
const MAX_FEEDBACK_FILES = 2000;

export type Role = "owner" | "publisher";
export interface Member {
  fingerprint: string;
  publicKey: string;
  role: Role;
  label: string;
}
export interface CatalogManifest {
  title: string;
  owner: string;
  members: Member[];
  sequence: number;
  updatedAt: string;
}
export interface Catalog {
  format: "orvlet-agent-catalog";
  version: 1;
  manifest: CatalogManifest;
  signature: SignatureBlock;
}
export interface Suspension {
  version: string | "*";
  reason: string;
  by: string;
  at: string;
}
export interface StatusManifest {
  name: string;
  suspended: Suspension[];
  sequence: number;
  updatedAt: string;
}
export interface FeedbackManifest {
  name: string;
  version: string;
  rating: "up" | "down";
  message: string;
  at: string;
}

export interface CatalogEntry {
  name: string;
  publisher: string;
  versions: { version: string; bundle: AgentBundle; file: string }[];
  rejected: { file: string; reason: string }[];
  status: StatusManifest | null;
  statusSequence: number;
}

/** Bounded read of one regular file in the catalog (never follows a directory or device). */
async function readBounded(path: string, max: number): Promise<string | null> {
  let info;
  try {
    info = await stat(path);
  } catch {
    return null;
  }
  if (!info.isFile()) return null;
  if (info.size > max) throw new DomainError("invalid_input", `${path} is larger than ${Math.round(max / 1024)} KiB.`);
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(info.size);
    await handle.read(buffer, 0, info.size, 0);
    return buffer.toString("utf8");
  } finally {
    await handle.close();
  }
}

/** Exclusive-create write of a public catalog file (0644: the folder is shared). */
async function writeNew(path: string, value: unknown): Promise<void> {
  const handle = await open(path, "wx", 0o644).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") throw new DomainError("conflict", `${path} already exists.`);
    throw error;
  });
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 1)}\n`);
  } finally {
    await handle.close();
  }
}

async function writeReplace(path: string, value: unknown): Promise<void> {
  // Catalog documents are shared with other people, so they are readable (not 0600); the rename is atomic.
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 1)}\n`, { mode: 0o644 });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export async function readCatalog(dir: string): Promise<Catalog> {
  const text = await readBounded(join(dir, CATALOG_FILE), MAX_DOC);
  if (text === null) throw new DomainError("not_found", `${dir} is not an agent catalog (no ${CATALOG_FILE}).`);
  let parsed: Catalog;
  try {
    parsed = JSON.parse(text) as Catalog;
  } catch {
    throw new DomainError("invalid_input", "The catalog file is damaged.");
  }
  if (parsed?.format !== "orvlet-agent-catalog" || parsed.version !== 1) throw new DomainError("invalid_input", "The catalog file is damaged.");
  const signature = verifyDocument(CATALOG_PURPOSE, parsed.manifest, parsed.signature, "The catalog");
  const m = parsed.manifest;
  const owner = m.members.find((x) => x.role === "owner");
  if (signature.fingerprint !== m.owner || !owner || owner.fingerprint !== m.owner) {
    throw new DomainError("invalid_input", "The catalog is not signed by its owner.");
  }
  for (const member of m.members) {
    if (fingerprintOf(member.publicKey) !== member.fingerprint) throw new DomainError("invalid_input", "The catalog lists a member whose key does not match its fingerprint.");
  }
  return parsed;
}

export async function initCatalog(dir: string, identity: Identity, title: string): Promise<Catalog> {
  await mkdir(dir, { recursive: true, mode: 0o755 });
  const manifest: CatalogManifest = {
    title,
    owner: identity.fingerprint,
    members: [{ fingerprint: identity.fingerprint, publicKey: identity.publicKey, role: "owner", label: "owner" }],
    sequence: 1,
    updatedAt: new Date().toISOString(),
  };
  const catalog: Catalog = { format: "orvlet-agent-catalog", version: 1, manifest, signature: signDocument(identity, CATALOG_PURPOSE, manifest) };
  await writeNew(join(dir, CATALOG_FILE), catalog);
  return catalog;
}

export async function changeMembers(dir: string, identity: Identity, change: (members: Member[]) => Member[]): Promise<Catalog> {
  const current = await readCatalog(dir);
  if (current.manifest.owner !== identity.fingerprint) throw new DomainError("permission", "Only the catalog owner can change its members.");
  const members = change(current.manifest.members);
  if (!members.some((m) => m.role === "owner" && m.fingerprint === identity.fingerprint)) throw new DomainError("refused", "The owner cannot be removed.");
  const manifest: CatalogManifest = { ...current.manifest, members, sequence: current.manifest.sequence + 1, updatedAt: new Date().toISOString() };
  const catalog: Catalog = { format: "orvlet-agent-catalog", version: 1, manifest, signature: signDocument(identity, CATALOG_PURPOSE, manifest) };
  await writeReplace(join(dir, CATALOG_FILE), catalog);
  return catalog;
}

export function memberFromPublicKey(publicKey: string, role: Role, label: string): Member {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ed25519") throw new Error("not ed25519");
  } catch {
    throw new DomainError("invalid_input", "--public-key must be the base64 Ed25519 public key that `orvlet agents identity` prints.");
  }
  return { fingerprint: fingerprintOf(publicKey), publicKey, role, label };
}

function roleOf(catalog: Catalog, fingerprint: string): Role | null {
  return catalog.manifest.members.find((m) => m.fingerprint === fingerprint)?.role ?? null;
}

async function readStatus(dir: string, catalog: Catalog, name: string, publisher: string | null): Promise<{ status: StatusManifest | null; problem?: string }> {
  const text = await readBounded(join(dir, "agents", name, "status.json"), MAX_DOC);
  if (text === null) return { status: null };
  try {
    const doc = JSON.parse(text) as { manifest: StatusManifest; signature: SignatureBlock };
    const s = verifyDocument(STATUS_PURPOSE, doc.manifest, doc.signature, "The status record");
    const allowed = s.fingerprint === catalog.manifest.owner || (s.fingerprint === publisher && roleOf(catalog, s.fingerprint) !== null);
    if (!allowed || doc.manifest.name !== name) return { status: null, problem: "the status record is not signed by the owner or the agent's publisher" };
    return { status: doc.manifest };
  } catch (error) {
    return { status: null, problem: error instanceof Error ? error.message : String(error) };
  }
}

/** Every agent in the catalog, verified: valid versions in order, rejected files with reasons. */
export async function scanCatalog(dir: string, catalog: Catalog): Promise<CatalogEntry[]> {
  let names: string[] = [];
  try {
    names = (await readdir(join(dir, "agents"), { withFileTypes: true })).filter((d) => d.isDirectory() && NAME_PATTERN.test(d.name)).map((d) => d.name).sort();
  } catch {
    names = [];
  }
  const entries: CatalogEntry[] = [];
  for (const name of names) {
    const files = (await readdir(join(dir, "agents", name))).filter((f) => f.endsWith(".orvletagent")).slice(0, MAX_VERSIONS);
    const candidates: { file: string; bundle: AgentBundle; signer: string }[] = [];
    const rejected: { file: string; reason: string }[] = [];
    for (const file of files) {
      try {
        const text = await readBounded(join(dir, "agents", name, file), 1024 * 1024);
        if (text === null) throw new DomainError("invalid_input", "not a regular file");
        const bundle = verifyBundle(text, file);
        if (bundle.manifest.name !== name) throw new DomainError("invalid_input", `it is the agent ${bundle.manifest.name}, filed under ${name}`);
        if (file !== `${bundle.manifest.version}.orvletagent`) throw new DomainError("invalid_input", `it is version ${bundle.manifest.version}, filed as ${file}`);
        if (roleOf(catalog, bundle.signature.fingerprint) === null) throw new DomainError("invalid_input", "its signer is not a member of this catalog");
        candidates.push({ file, bundle, signer: bundle.signature.fingerprint });
      } catch (error) {
        rejected.push({ file, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    candidates.sort((a, b) => compareVersions(a.bundle.manifest.version, b.bundle.manifest.version) || a.bundle.signature.signedAt.localeCompare(b.bundle.signature.signedAt));
    // The first publisher of a name (earliest signature) owns it; later versions must come from that key or the owner.
    const earliest = [...candidates].sort((a, b) => a.bundle.signature.signedAt.localeCompare(b.bundle.signature.signedAt))[0];
    const publisher = earliest?.signer ?? null;
    const versions: CatalogEntry["versions"] = [];
    for (const c of candidates) {
      if (c.signer !== publisher && c.signer !== catalog.manifest.owner) {
        rejected.push({ file: c.file, reason: "it is signed by a member who does not own this agent name" });
      } else versions.push({ version: c.bundle.manifest.version, bundle: c.bundle, file: c.file });
    }
    const { status, problem } = await readStatus(dir, catalog, name, publisher);
    if (problem) rejected.push({ file: "status.json", reason: problem });
    entries.push({ name, publisher: publisher ?? "", versions, rejected, status, statusSequence: status?.sequence ?? 0 });
  }
  return entries;
}

export function suspensionOf(entry: CatalogEntry, version: string): Suspension | null {
  return entry.status?.suspended.find((s) => s.version === "*" || s.version === version) ?? null;
}

export async function publishToCatalog(dir: string, catalog: Catalog, bundleText: string): Promise<{ manifest: BundleManifest; file: string }> {
  const bundle = verifyBundle(bundleText);
  const signer = bundle.signature.fingerprint;
  if (roleOf(catalog, signer) === null) throw new DomainError("permission", "The bundle's signer is not a member of this catalog. Ask the owner to add their key.");
  const name = bundle.manifest.name;
  const entry = (await scanCatalog(dir, catalog)).find((e) => e.name === name);
  if (entry && entry.versions.length > 0 && signer !== entry.publisher && signer !== catalog.manifest.owner) {
    throw new DomainError("permission", `The agent name ${name} belongs to another publisher (${entry.publisher}).`);
  }
  const latest = entry?.versions.at(-1)?.version;
  if (latest && compareVersions(bundle.manifest.version, latest) <= 0) {
    throw new DomainError("refused", `Version ${bundle.manifest.version} is not newer than the published ${latest}.`);
  }
  const folder = join(dir, "agents", name);
  await mkdir(folder, { recursive: true, mode: 0o755 });
  const file = join(folder, `${bundle.manifest.version}.orvletagent`);
  const handle = await open(file, "wx", 0o644).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") throw new DomainError("conflict", `${file} already exists.`);
    throw error;
  });
  try {
    await handle.writeFile(bundleText);
  } finally {
    await handle.close();
  }
  return { manifest: bundle.manifest, file };
}

export async function setSuspension(input: { dir: string; catalog: Catalog; identity: Identity; name: string; version: string | "*"; reason?: string; suspend: boolean }): Promise<StatusManifest> {
  const entry = (await scanCatalog(input.dir, input.catalog)).find((e) => e.name === input.name);
  if (!entry || entry.versions.length === 0) throw new DomainError("not_found", `The catalog has no agent ${input.name}.`);
  if (input.identity.fingerprint !== input.catalog.manifest.owner && input.identity.fingerprint !== entry.publisher) {
    throw new DomainError("permission", "Only the catalog owner or the agent's publisher can change its status.");
  }
  if (input.version !== "*" && !entry.versions.some((v) => v.version === input.version)) throw new DomainError("not_found", `The catalog has no version ${input.version} of ${input.name}.`);
  const current = entry.status?.suspended ?? [];
  const suspended = input.suspend
    ? [...current.filter((s) => s.version !== input.version), { version: input.version, reason: input.reason ?? "", by: input.identity.fingerprint, at: new Date().toISOString() }]
    : input.version === "*"
      ? []
      : current.filter((s) => s.version !== input.version);
  const manifest: StatusManifest = { name: input.name, suspended, sequence: entry.statusSequence + 1, updatedAt: new Date().toISOString() };
  await writeReplace(join(input.dir, "agents", input.name, "status.json"), { manifest, signature: signDocument(input.identity, STATUS_PURPOSE, manifest) });
  return manifest;
}

export async function writeFeedback(input: { dir: string; identity: Identity; name: string; version: string; rating: "up" | "down"; message: string }): Promise<string> {
  if (input.message.length > 2000) throw new DomainError("invalid_input", "--message is longer than 2,000 characters.");
  const manifest: FeedbackManifest = { name: input.name, version: input.version, rating: input.rating, message: redactSecretText(input.message), at: new Date().toISOString() };
  const folder = join(input.dir, "feedback", input.name);
  await mkdir(folder, { recursive: true, mode: 0o755 });
  const file = join(folder, `${manifest.at.replace(/[:.]/gu, "-")}-${input.identity.fingerprint.replace(/:/gu, "").slice(0, 8)}.json`);
  await writeNew(file, { manifest, signature: signDocument(input.identity, FEEDBACK_PURPOSE, manifest) });
  return file;
}

export async function readFeedback(dir: string, catalog: Catalog, name: string): Promise<{ items: (FeedbackManifest & { by: string; label?: string })[]; skipped: number }> {
  let files: string[] = [];
  try {
    files = (await readdir(join(dir, "feedback", name))).filter((f) => f.endsWith(".json")).sort().slice(0, MAX_FEEDBACK_FILES);
  } catch {
    return { items: [], skipped: 0 };
  }
  const items: (FeedbackManifest & { by: string; label?: string })[] = [];
  let skipped = 0;
  for (const file of files) {
    try {
      const text = await readBounded(join(dir, "feedback", name, file), MAX_FEEDBACK);
      if (text === null) throw new Error("not a file");
      const doc = JSON.parse(text) as { manifest: FeedbackManifest; signature: SignatureBlock };
      const s = verifyDocument(FEEDBACK_PURPOSE, doc.manifest, doc.signature, "Feedback");
      if (doc.manifest.name !== name || (doc.manifest.rating !== "up" && doc.manifest.rating !== "down")) throw new Error("wrong agent");
      const label = catalog.manifest.members.find((m) => m.fingerprint === s.fingerprint)?.label;
      items.push({ ...doc.manifest, by: s.fingerprint, ...(label ? { label } : {}) });
    } catch {
      skipped += 1;
    }
  }
  return { items, skipped };
}

// ---- Pinning (trusted.json) ----

export interface Trusted {
  version: 1;
  publishers: { fingerprint: string; acceptedAt: string }[];
  catalogs: { dir: string; owner: string; pinnedAt: string }[];
}

const trustedPath = (env: NodeJS.ProcessEnv) => join(bundleStateDir(env), "trusted.json");

export async function readTrusted(env: NodeJS.ProcessEnv): Promise<Trusted> {
  return await readJsonFile<Trusted>(trustedPath(env), () => ({ version: 1, publishers: [], catalogs: [] }));
}

export async function writeTrusted(env: NodeJS.ProcessEnv, trusted: Trusted): Promise<void> {
  await writeJsonFile(trustedPath(env), trusted);
}

/** Opens a catalog whose owner is pinned, or pins it when `owner` matches; refuses otherwise. */
export async function openPinnedCatalog(env: NodeJS.ProcessEnv, dir: string, owner?: string): Promise<Catalog> {
  const catalog = await readCatalog(dir);
  const trusted = await readTrusted(env);
  const pin = trusted.catalogs.find((c) => c.dir === dir);
  if (pin) {
    if (pin.owner !== catalog.manifest.owner) throw new DomainError("refused", "The catalog was replaced: its owner key is not the one you pinned.");
    return catalog;
  }
  if (!owner) {
    throw new DomainError("refused", `This catalog is new to you. Its owner key is ${catalog.manifest.owner}; check it with the owner, then repeat with --owner ${catalog.manifest.owner}.`);
  }
  if (owner !== catalog.manifest.owner) throw new DomainError("refused", `The catalog owner is ${catalog.manifest.owner}, not ${owner}.`);
  trusted.catalogs.push({ dir, owner, pinnedAt: new Date().toISOString() });
  await writeTrusted(env, trusted);
  return catalog;
}
