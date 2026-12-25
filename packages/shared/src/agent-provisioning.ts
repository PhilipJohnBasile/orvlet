/**
 * Agent provisioning manifest (specs/agent-profiles.md, "Agent provisioning manifest"): a portable,
 * reviewable JSON file of named agent profiles with a stable local identity and provider references.
 * It can only narrow: it never carries a secret, never raises a permission and never grants a tool.
 * Pure; the Host's subagents service owns reading, writing and provider resolution.
 */
import { z } from "zod";
import { findSecretSpans, SECRET_TOKEN_PATTERNS } from "./privacy-filter/secret-patterns.js";
import type { SubAgentConfig } from "./subagents-types.js";

export const AGENT_PROVISIONING_FORMAT = "orvlet.agent-provisioning";
export const AGENT_PROVISIONING_MAX_AGENTS = 64;
export const AGENT_PROVISIONING_MAX_BYTES = 2_000_000;

/** Token shapes this manifest refuses on top of the shared privacy-filter detectors. */
const EXTRA_SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{20,}/u,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{12,}/u,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/u,
  /\bglpat-[A-Za-z0-9_-]{16,}/u,
  /\bhf_[A-Za-z0-9]{20,}/u,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/u,
  /\b(?:password|passwd|pwd|passphrase)\s*[:=]\s*["']?[^\s"']{4,}/iu,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
];
const SHARED_SECRET_PATTERNS = SECRET_TOKEN_PATTERNS.map((pattern) => new RegExp(pattern.source, pattern.flags.replace("g", "")));

/** True when a string looks like a key, token, password or private key. */
export function looksLikeSecret(value: string): boolean {
  if (EXTRA_SECRET_PATTERNS.some((pattern) => pattern.test(value))) return true;
  if (SHARED_SECRET_PATTERNS.some((pattern) => pattern.test(value))) return true;
  return findSecretSpans(value).length > 0;
}

/** Every string value of `value` with its path, for the secret check of the whole entry. */
function stringsOf(value: unknown, path: string, out: { path: string; text: string }[], depth = 0): void {
  if (depth > 8 || out.length > 4_096) return;
  if (typeof value === "string") out.push({ path, text: value });
  else if (Array.isArray(value)) value.forEach((item, index) => stringsOf(item, `${path}[${index}]`, out, depth + 1));
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      stringsOf(key, `${path}.<key>`, out, depth + 1);
      stringsOf(item, path ? `${path}.${key}` : key, out, depth + 1);
    }
  }
}

/** The first field of `value` that holds something secret-looking, or undefined. */
export function secretFieldOf(value: unknown): string | undefined {
  const strings: { path: string; text: string }[] = [];
  stringsOf(value, "", strings);
  return strings.find((entry) => looksLikeSecret(entry.text))?.path;
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
/** One line of text: no control characters, no backslash (profile files store these lines verbatim). */
const singleLine = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => !CONTROL.test(value), "Must be one line without control characters.")
    .refine((value) => !value.includes("\\"), "Must not contain a backslash.");

const PROVIDER_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const credentialReferenceSchema = z
  .object({
    provider: z
      .string()
      .regex(PROVIDER_REFERENCE, "A provider reference is a provider id (letters, digits, '.', '_', ':' or '-').")
      .refine((value) => !value.includes(".."), "A provider reference must not contain '..'."),
  })
  .strict();

const nameList = z.array(singleLine(128)).max(256);

const manifestModelSelectionSchema = z
  .object({
    providerId: singleLine(200),
    modelId: singleLine(400),
    options: z.object({ reasoningLevel: singleLine(64).optional() }).strict().optional(),
  })
  .strict();

const LOCAL_IDENTITY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export const agentProvisioningEntrySchema = z
  .object({
    /** Stable local identity (a UUID assigned on this Mac); never an organization account id. */
    id: z.string().regex(LOCAL_IDENTITY, "The identity must be a local UUID.").optional(),
    name: z.string().trim().regex(/^[a-zA-Z0-9-]{3,50}$/u, "Name: 3-50 letters, numbers or hyphens."),
    description: singleLine(1_000),
    systemPrompt: z
      .string()
      .max(20_000)
      .refine((value) => value.trim().length > 0, "System prompt is required.")
      .refine((value) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value), "The system prompt has control characters."),
    color: z.enum(["red", "blue", "green", "yellow", "purple", "orange", "pink", "cyan"]).optional(),
    tools: nameList.optional(),
    disallowedTools: nameList.optional(),
    skills: nameList.optional(),
    promptProfile: z.enum(["full", "compact", "minimal"]).optional(),
    /** Only the lowest default is accepted: an imported profile can never raise the composer's mode. */
    defaultPermissionMode: z.literal("ask").optional(),
    /** Plan mode narrows; `auto` is never accepted from a manifest. */
    permissionMode: z.literal("plan").optional(),
    maxTurns: z.number().int().min(1).max(1_000).optional(),
    memory: z.enum(["user", "project", "local"]).optional(),
    modelSelection: manifestModelSelectionSchema.optional(),
    credentialReferences: z.array(credentialReferenceSchema).max(16).optional(),
  })
  .strict();
export type AgentProvisioningEntry = z.infer<typeof agentProvisioningEntrySchema>;

export const agentProvisioningManifestSchema = z
  .object({
    format: z.literal(AGENT_PROVISIONING_FORMAT),
    version: z.literal(1),
    /** A label naming who prepared the manifest. It is shown as unverified and grants nothing. */
    organization: z.object({ name: singleLine(120) }).strict(),
    agents: z.array(z.unknown()).max(AGENT_PROVISIONING_MAX_AGENTS),
  })
  .strict();

export interface AgentProvisioningManifest {
  format: typeof AGENT_PROVISIONING_FORMAT;
  version: 1;
  organization: { name: string };
  agents: AgentProvisioningEntry[];
}

export interface ParsedAgentProvisioningManifest {
  organization: { name: string };
  /** Valid entries in manifest order. */
  entries: AgentProvisioningEntry[];
  /** Entries that failed validation; the rest of the manifest is still usable. */
  invalid: { index: number; name?: string; message: string }[];
}

/** Parses manifest text; the header must be valid, entries are validated one by one. */
export function parseAgentProvisioningManifest(text: string): ParsedAgentProvisioningManifest {
  if (text.length > AGENT_PROVISIONING_MAX_BYTES) throw new Error("The provisioning manifest is too large.");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("The provisioning manifest is not valid JSON.");
  }
  const header = agentProvisioningManifestSchema.safeParse(raw);
  if (!header.success) {
    const issue = header.error.issues[0];
    throw new Error(`Not an Orvlet provisioning manifest: ${issue ? `${issue.path.join(".") || "file"}: ${issue.message}` : "invalid"}`);
  }
  if (looksLikeSecret(header.data.organization.name)) throw new Error("Not an Orvlet provisioning manifest: organization.name: A manifest must not contain a secret.");
  const entries: AgentProvisioningEntry[] = [];
  const invalid: ParsedAgentProvisioningManifest["invalid"] = [];
  header.data.agents.forEach((candidate, index) => {
    const rawName = (candidate as { name?: unknown } | null)?.name;
    const name = typeof rawName === "string" ? rawName.slice(0, 50) : undefined;
    // The secret check runs on every string of the entry (lists, references, model ids, unknown
    // fields), before the schema, so a secret never reaches a profile file or an error message.
    const secretField = secretFieldOf(candidate);
    if (secretField !== undefined) {
      invalid.push({ index, ...(name && !looksLikeSecret(name) ? { name } : {}), message: `${secretField || "entry"}: A manifest must not contain a secret.` });
      return;
    }
    const parsed = agentProvisioningEntrySchema.safeParse(candidate);
    if (parsed.success) {
      entries.push(parsed.data);
      return;
    }
    const issue = parsed.error.issues[0];
    invalid.push({ index, ...(name ? { name } : {}), message: issue ? `${issue.path.join(".") || "entry"}: ${issue.message}` : "Invalid entry." });
  });
  return { organization: { name: header.data.organization.name.trim() }, entries, invalid };
}

export function serializeAgentProvisioningManifest(manifest: AgentProvisioningManifest): string {
  // Round trip through the schema so an export can never contain something an import would refuse.
  const agents = manifest.agents.map((entry) => agentProvisioningEntrySchema.parse(entry));
  return `${JSON.stringify({ ...manifest, agents }, null, 2)}\n`;
}

function listOrUndefined(values: readonly string[] | undefined): string[] | undefined {
  return values && values.length > 0 ? [...values] : undefined;
}

/**
 * The comparable shape of a profile or entry; absent and empty lists read the same. Every
 * permission field is compared as written, so a local `permissionMode: auto` differs from none.
 */
export function canonicalProvisionedProfile(value: Partial<SubAgentConfig>): string {
  return JSON.stringify({
    name: (value.name ?? "").trim().toLowerCase(),
    description: (value.description ?? "").trim(),
    systemPrompt: (value.systemPrompt ?? "").trim(),
    color: value.color,
    tools: listOrUndefined(value.tools),
    disallowedTools: listOrUndefined(value.disallowedTools),
    skills: listOrUndefined(value.skills),
    promptProfile: value.promptProfile,
    defaultPermissionMode: value.defaultPermissionMode,
    permissionMode: value.permissionMode,
    maxTurns: value.maxTurns,
    memory: value.memory,
    modelSelection: value.modelSelection
      ? {
          providerId: value.modelSelection.providerId,
          modelId: value.modelSelection.modelId,
          reasoningLevel: value.modelSelection.options?.reasoningLevel,
        }
      : undefined,
  });
}

/** An entry as the profile config the subagents service writes. */
export function provisioningEntryToConfig(entry: AgentProvisioningEntry): SubAgentConfig {
  const { credentialReferences: _references, id: _id, ...config } = entry;
  return { ...config, name: entry.name.trim() } as SubAgentConfig;
}

/** Whether the Host that owns provider configuration can use a referenced provider. */
export type ProviderReferenceStatus = "ready" | "not-ready" | "disabled" | "missing" | "unverified";
export interface ProviderReferenceView {
  provider: string;
  status: ProviderReferenceStatus;
}

export type AgentProvisioningAction = "create" | "unchanged" | "conflict" | "duplicate" | "invalid";
export interface AgentProvisioningPlanEntry {
  name: string;
  action: AgentProvisioningAction;
  reason?: string;
  /** Provider references of the entry and how this Host resolved each. */
  references: ProviderReferenceView[];
  /** Provider references that are not ready on this Host. */
  needsSetup: string[];
  /** The validated entry, for inspection before anything is written. */
  entry?: AgentProvisioningEntry;
}

export type AgentProvisioningResolution = "skip" | "replace" | "keep-both";

/** Names of the built-in agents, compared without case. */
export function isReservedAgentName(name: string, reserved: Iterable<string>): boolean {
  const lower = name.trim().toLowerCase();
  for (const candidate of reserved) if (candidate.toLowerCase() === lower) return true;
  return false;
}

/** Decides what an import would do, without writing anything. */
export function planAgentProvisioningImport(input: {
  parsed: ParsedAgentProvisioningManifest;
  /** Existing user profiles by lower-case name. */
  existing: ReadonlyMap<string, Partial<SubAgentConfig>>;
  reservedNames: Iterable<string>;
  /** Identities already used by other local profiles, by identity. */
  identities?: ReadonlyMap<string, string>;
  referenceStatus?: (provider: string) => ProviderReferenceStatus;
  /** Returns a reason when an entry cannot be stored exactly as a profile file. */
  storageProblem?: (entry: AgentProvisioningEntry) => string | undefined;
}): AgentProvisioningPlanEntry[] {
  const plan: AgentProvisioningPlanEntry[] = [];
  const seen = new Set<string>();
  const resolve = (entry: AgentProvisioningEntry): ProviderReferenceView[] =>
    (entry.credentialReferences ?? []).map((ref) => ({ provider: ref.provider, status: input.referenceStatus?.(ref.provider) ?? "unverified" }));
  for (const invalid of input.parsed.invalid) {
    plan.push({ name: invalid.name ?? `#${invalid.index + 1}`, action: "invalid", reason: invalid.message, references: [], needsSetup: [] });
  }
  for (const entry of input.parsed.entries) {
    const key = entry.name.toLowerCase();
    const references = resolve(entry);
    const base = { name: entry.name, references, needsSetup: references.filter((ref) => ref.status !== "ready").map((ref) => ref.provider), entry };
    const owner = entry.id ? input.identities?.get(entry.id) : undefined;
    const storage = input.storageProblem?.(entry);
    if (isReservedAgentName(entry.name, input.reservedNames)) {
      plan.push({ ...base, action: "invalid", reason: "The name is reserved by a built-in agent." });
    } else if (seen.has(key)) {
      plan.push({ ...base, action: "duplicate", reason: "The manifest lists this name more than once; only the first is used." });
    } else if (owner !== undefined && owner !== key) {
      plan.push({ ...base, action: "invalid", reason: `The identity belongs to the local profile ${owner}.` });
    } else if (storage) {
      plan.push({ ...base, action: "invalid", reason: storage });
    } else {
      const current = input.existing.get(key);
      if (!current) plan.push({ ...base, action: "create" });
      else if (canonicalProvisionedProfile(current) === canonicalProvisionedProfile(entry)) plan.push({ ...base, action: "unchanged" });
      else plan.push({ ...base, action: "conflict", reason: "A profile with this name already exists with different content." });
    }
    seen.add(key);
  }
  return plan;
}
