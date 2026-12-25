// Persistence for remote control (specs/remote-control.md): `{home}/.orvlet/v2/remote-control.json`.
// The switch, address, port and the public certificate are plain; the TLS private key, the device
// token hashes and the activity log are sealed with the OS-backed credential encryption (Keychain
// on macOS). Writes are serialized and atomic; nothing is written when encryption is unavailable.
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { ensureSingleLink } from "@orvlet/shared/node";
import { dirname } from "node:path";
import { z } from "zod";
import {
  REMOTE_ARTIFACT_MAX_SHARES,
  remoteArtifactAccessSchema,
  remoteArtifactKindSchema,
  remoteArtifactScopeSchema,
  REMOTE_CONTROL_DEFAULT_PORT,
  REMOTE_CONTROL_MAX_START_PROJECTS,
  remoteControlActionKindSchema,
  remoteControlStartProjectInputSchema,
  remoteControlActionOutcomeSchema,
  remoteControlConfigSchema,
  type RemoteControlActivityEntry,
  type RemoteControlConfig,
  type RemoteControlState,
} from "@orvlet/shared";

import { deviceScopes, ENVIRONMENT_SCOPES, environmentScopeSchema, LINK_ACCESS_MODES } from "@orvlet/shared/peer-environments";
import { certificateFingerprint } from "./remoteControlCertificate.js";
import { formatPairingCode } from "./remoteControlAuth.js";
import { formatRemoteControlUrl } from "./remoteControlNetwork.js";

export const MAX_ACTIVITY_ENTRIES = 200;
export const ACTIVITY_RETENTION_MS = 30 * 24 * 60 * 60_000;

export interface EncryptionPort {
  encrypt(plaintext: string): Promise<string>;
  decrypt(ciphertext: string): Promise<string>;
}

const deviceRecordSchema = z
  .object({
    id: z.string().min(1).max(64),
    name: z.string().min(1).max(64),
    tokenHash: z.string().regex(/^[0-9a-f]{64}$/u),
    pairedAt: z.number().int().nonnegative(),
    lastSeenAt: z.number().int().nonnegative().nullable(),
    // Scoped grant (specs/peer-environments.md). Missing in devices paired before scopes: legacy set.
    scopes: z.array(environmentScopeSchema).max(16).optional(),
    // Opt-in phone pages and the answer-questions grant the owner turned on for this device at the Mac
    // (rows 3218-3220, 3203). Absent means all off; answerQuestions is absent in older records and then off.
    phoneAccess: z.object({ workspace: z.boolean(), schedules: z.boolean(), settings: z.boolean(), answerQuestions: z.boolean().default(false) }).strict().optional(),
    // A linked environment (an outside agent), not a person's phone: its access mode, machine, and sliding expiry.
    link: z
      .object({
        access: z.enum(LINK_ACCESS_MODES),
        machine: z.string().min(1).max(64),
        expiresAt: z.number().int().nonnegative().optional(),
        maxExpiresAt: z.number().int().nonnegative().optional(),
        renewedAt: z.number().int().nonnegative().optional(),
      })
      .strict()
      .optional(),
    // RFC 9449 DPoP-bound direct client session with bounded sliding auto-renewal.
    dpop: z
      .object({
        jkt: z.string().min(16).max(128),
        expiresAt: z.number().int().nonnegative(),
        maxExpiresAt: z.number().int().nonnegative(),
        renewedAt: z.number().int().nonnegative().optional(),
        rotatedAt: z.number().int().nonnegative().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type RemoteDeviceRecord = z.infer<typeof deviceRecordSchema>;

const activitySchema = z
  .object({
    at: z.number().int().nonnegative(),
    device: z.string().max(64),
    action: z.union([
      remoteControlActionKindSchema,
      z.enum(["start", "pair", "broker-pair", "renew", "rotate", "revoke", "signout", "share", "unshare", "suggest", "phone-access"]),
    ]),
    taskTitle: z.string().max(200).optional(),
    outcome: remoteControlActionOutcomeSchema,
    commandId: z.string().min(1).max(512).optional(),
  })
  .strict();

const startProjectSchema = remoteControlStartProjectInputSchema.extend({ id: z.string().min(1).max(64) }).strict();

// A share of one artifact version (specs/remote-control-shared-artifacts-row1364.md).
const artifactShareSchema = remoteArtifactScopeSchema
  .extend({
    id: z.string().min(1).max(64),
    title: z.string().min(1).max(200),
    projectName: z.string().min(1).max(200),
    kind: remoteArtifactKindSchema,
    access: remoteArtifactAccessSchema,
    deviceIds: z.array(z.string().min(1).max(64)).min(1).max(100),
    sharedAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type RemoteArtifactShareRecord = z.infer<typeof artifactShareSchema>;

const sealedSchema = z
  .object({
    privateKeyPem: z.string().nullable(),
    devices: z.array(deviceRecordSchema).max(100),
    activity: z.array(activitySchema).max(MAX_ACTIVITY_ENTRIES),
    // Projects paired devices may start tasks in (specs/remote-control.md, "The allowlist").
    // Missing in files written before this existed, and then empty: the default is none.
    startProjects: z.array(startProjectSchema).max(REMOTE_CONTROL_MAX_START_PROJECTS).default([]),
    // Artifact versions shared with paired devices; missing in older files, and then none.
    artifactShares: z.array(artifactShareSchema).max(REMOTE_ARTIFACT_MAX_SHARES).default([]),
    // Tasks a linked environment started, so a link below full may change only those.
    linkTaskIds: z.array(z.string().min(1).max(512)).max(500).default([]),
  })
  .strict();
export type RemoteControlSealed = z.infer<typeof sealedSchema>;

const fileSchema = z
  .object({
    version: z.literal(1),
    config: remoteControlConfigSchema,
    certificatePem: z.string().nullable(),
    sealed: z.string().nullable(),
  })
  .strict();

export interface RemoteControlData {
  config: RemoteControlConfig;
  certificatePem: string | null;
  sealed: RemoteControlSealed;
}

export const DEFAULT_REMOTE_CONTROL_CONFIG: RemoteControlConfig = {
  enabled: false,
  address: null,
  port: REMOTE_CONTROL_DEFAULT_PORT,
};

export function emptyRemoteControlData(): RemoteControlData {
  return {
    config: { ...DEFAULT_REMOTE_CONTROL_CONFIG },
    certificatePem: null,
    sealed: { privateKeyPem: null, devices: [], activity: [], startProjects: [], artifactShares: [], linkTaskIds: [] },
  };
}

/** Newest first, at most 200 entries and 30 days. */
export function appendActivity(
  activity: readonly RemoteControlActivityEntry[],
  entry: RemoteControlActivityEntry,
  now: number,
): RemoteControlActivityEntry[] {
  return [entry, ...activity]
    .filter((item) => item.at > now - ACTIVITY_RETENTION_MS)
    .slice(0, MAX_ACTIVITY_ENTRIES);
}

export type LoadResult =
  | { kind: "loaded"; data: RemoteControlData }
  | { kind: "missing" }
  | { kind: "unreadable"; reason: string };

type RemoteControlEnvelope = z.infer<typeof fileSchema>;
type EnvelopeResult =
  | { kind: "loaded"; data: RemoteControlEnvelope }
  | { kind: "missing" }
  | { kind: "unreadable"; reason: string };
export type HeaderResult =
  | { kind: "loaded"; data: { config: RemoteControlConfig; certificatePem: string | null; hasSealed: boolean } }
  | { kind: "missing" }
  | { kind: "unreadable"; reason: string };

export class RemoteControlStore {
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly filePath: string,
    private readonly encryption: EncryptionPort,
  ) {}

  private async readEnvelope(): Promise<EnvelopeResult> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
      return { kind: "unreadable", reason: "The remote control settings file could not be read." };
    }
    try {
      return { kind: "loaded", data: fileSchema.parse(JSON.parse(raw)) };
    } catch {
      return { kind: "unreadable", reason: "The remote control settings file is not valid." };
    }
  }

  /** Public configuration can be read without opening OS credentials. */
  async loadHeader(): Promise<HeaderResult> {
    const loaded = await this.readEnvelope();
    if (loaded.kind !== "loaded") return loaded;
    return {
      kind: "loaded",
      data: { config: loaded.data.config, certificatePem: loaded.data.certificatePem, hasSealed: loaded.data.sealed !== null },
    };
  }

  async load(): Promise<LoadResult> {
    const loaded = await this.readEnvelope();
    if (loaded.kind !== "loaded") return loaded;
    const parsed = loaded.data;
    let sealed: RemoteControlSealed = { privateKeyPem: null, devices: [], activity: [], startProjects: [], artifactShares: [], linkTaskIds: [] };
    if (parsed.sealed) {
      try {
        sealed = sealedSchema.parse(JSON.parse(await this.encryption.decrypt(parsed.sealed)));
      } catch {
        return {
          kind: "unreadable",
          reason: "Paired devices could not be read with this Mac's keychain.",
        };
      }
    }
    return {
      kind: "loaded",
      data: { config: parsed.config, certificatePem: parsed.certificatePem, sealed },
    };
  }

  /** Keeps a copy of a file that cannot be read before anything replaces it. */
  async backupUnreadable(now: number): Promise<void> {
    try {
      await copyFile(this.filePath, `${this.filePath}.unreadable-${now}`);
    } catch {
      // Nothing to keep.
    }
  }

  /** Turning off or editing an off configuration preserves its exact encrypted payload. */
  saveDisabledConfig(config: RemoteControlConfig): Promise<void> {
    const parsed = remoteControlConfigSchema.parse(config);
    if (parsed.enabled) return Promise.reject(new Error("Enabled remote control requires OS credential admission."));
    return this.enqueueWrite(async () => {
      const loaded = await this.readEnvelope();
      if (loaded.kind === "unreadable") throw new Error(loaded.reason);
      const prior = loaded.kind === "loaded" ? loaded.data : { version: 1 as const, certificatePem: null, sealed: null };
      await this.writeEnvelope({ ...prior, config: parsed });
    });
  }

  /** Serialized, atomic write. Rejects (and writes nothing) when encryption fails. */
  save(data: RemoteControlData): Promise<void> {
    return this.enqueueWrite(async () => {
      const sealed = await this.encryption.encrypt(JSON.stringify(sealedSchema.parse(data.sealed)));
      await this.writeEnvelope({ version: 1, config: data.config, certificatePem: data.certificatePem, sealed });
    });
  }

  private enqueueWrite(run: () => Promise<void>): Promise<void> {
    const next = this.writeChain.then(run, run);
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  private async writeEnvelope(data: RemoteControlEnvelope): Promise<void> {
    const content = `${JSON.stringify(fileSchema.parse(data), null, 2)}\n`;
    await mkdir(dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    // Exclusive creation: a planted name is never written through (specs/command-sandbox.md).
    try {
      await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
      await rename(temporary, this.filePath);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    await ensureSingleLink(this.filePath, async () => {
      const again = `${this.filePath}.${randomUUID()}.tmp`;
      await writeFile(again, content, { mode: 0o600, flag: "wx" });
      await rename(again, this.filePath);
    });
  }
}

const OS_UNAVAILABLE = "OS credential storage is unavailable, so remote control cannot be turned on.";

/** Stateless credential admission, called only inside the controller's serialized user operation. */
export async function admitRemoteControlCredentials(
  store: RemoteControlStore,
  encryptionAvailable: () => Promise<boolean>,
  data: RemoteControlData,
  protectedDataLoaded: boolean,
): Promise<{ available: boolean; data?: RemoteControlData; error: string | null }> {
  try {
    if (!(await encryptionAvailable())) return { available: false, error: OS_UNAVAILABLE };
  } catch {
    return { available: false, error: OS_UNAVAILABLE };
  }
  if (protectedDataLoaded) return { available: true, data, error: null };
  const loaded = await store.load();
  if (loaded.kind !== "loaded") {
    return {
      available: true,
      error: loaded.kind === "unreadable" ? loaded.reason : "The saved protected remote control settings could not be read. They were not replaced.",
    };
  }
  return { available: true, data: { ...loaded.data, config: data.config }, error: null };
}

/** Pure projection; the controller retains every mutable lifecycle field. */
export function projectRemoteControlState(input: {
  data: RemoteControlData;
  available: boolean | null;
  protectedDataLoaded: boolean;
  error: string | null;
  running: boolean;
  listening: { address: string; port: number } | null;
  pairing: { code: string; expiresAt: number; scopes?: string[]; linkCeiling?: "full" | "limited" | "read" } | null;
  pairingEndedReason: string | null;
  interfaces: RemoteControlState["interfaces"];
  blockedByAdministrator?: boolean;
  tailscaleHttps?: { active: boolean; url: string | null; message: string | null };
  previewTunnel?: { enabled: boolean; blockedByAdministrator: boolean; activeConnections: number };
}): RemoteControlState {
  const { data } = input;
  const localUrl = input.listening ? formatRemoteControlUrl(input.listening.address, input.listening.port) : null;
  // With Tailscale HTTPS on, pairing shows the .ts.net address (Tailscale's own certificate: no fingerprint pin).
  const tailscaleUrl = input.listening && input.tailscaleHttps?.active ? input.tailscaleHttps.url : null;
  const url = tailscaleUrl ? `${tailscaleUrl.replace(/\/$/u, "")}/` : localUrl;
  const fingerprint = data.certificatePem && input.listening ? certificateFingerprint(data.certificatePem) : null;
  return {
    available: input.available,
    protectedDataLoaded: input.protectedDataLoaded,
    config: { ...data.config },
    running: input.running,
    error: input.error ?? (input.available === false ? OS_UNAVAILABLE : null),
    url,
    fingerprint,
    interfaces: input.interfaces,
    pairing: input.pairing && url
      ? { code: formatPairingCode(input.pairing.code), expiresAt: input.pairing.expiresAt, qrText: tailscaleUrl ? url : `${url}#fp=${fingerprint ?? ""}`, scopes: input.pairing.scopes ?? [...ENVIRONMENT_SCOPES], ...(input.pairing.linkCeiling ? { linkCeiling: input.pairing.linkCeiling } : {}) }
      : null,
    pairingEndedReason: input.pairingEndedReason,
    devices: data.sealed.devices.map((device) => ({
      id: device.id,
      name: device.name,
      pairedAt: device.pairedAt,
      lastSeenAt: device.lastSeenAt,
      scopes: deviceScopes(device.scopes),
      phoneAccess: {
        workspace: device.phoneAccess?.workspace === true,
        schedules: device.phoneAccess?.schedules === true,
        settings: device.phoneAccess?.settings === true,
        answerQuestions: device.phoneAccess?.answerQuestions === true,
      },
      ...(device.link ? { link: device.link } : {}),
      ...(device.dpop ? { dpop: device.dpop } : {}),
    })),
    activity: data.sealed.activity.map((entry) => ({ ...entry })),
    startProjects: data.sealed.startProjects.map((project) => ({ ...project })),
    artifactShares: data.sealed.artifactShares.map((share) => ({ ...share, deviceIds: [...share.deviceIds] })),
    ...(input.blockedByAdministrator ? { blockedByAdministrator: true } : {}),
    ...(input.tailscaleHttps ? { tailscaleHttps: { ...input.tailscaleHttps } } : {}),
    ...(input.previewTunnel ? { previewTunnel: { ...input.previewTunnel } } : {}),
  };
}

export function remoteControlSentMessages(activity: readonly RemoteControlActivityEntry[]) {
  return activity
    .filter((entry) => (entry.action === "reply" || entry.action === "start") && entry.commandId)
    .map((entry) => ({ commandId: entry.commandId!, device: entry.device, ...(entry.action === "start" ? { started: true } : {}) }));
}
