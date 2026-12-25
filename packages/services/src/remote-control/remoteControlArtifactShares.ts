// Shared artifacts for paired devices in Main (specs/remote-control-shared-artifacts-row1364.md): the
// share grants (persisted by the controller in the sealed part of remote-control.json) and the
// suggestions waiting for the owner's answer (memory only, never replayed after a restart). Main
// checks every device request against the grants before anything is relayed; the window that has
// the project open reads and writes the artifact. Electron-free.
import { randomUUID } from "node:crypto";
import {
  REMOTE_ARTIFACT_MAX_SHARES,
  REMOTE_ARTIFACT_MAX_SUGGESTIONS_PER_SHARE,
  REMOTE_ARTIFACT_SUGGESTION_TIMEOUT_MS,
  remoteArtifactShareInputSchema,
  sameRemoteArtifact,
  type RemoteArtifactSuggestionRequest,
} from "@orvlet/shared";
import type { RelayArtifactResult, RemoteControlRelay } from "./remoteControlRelay.js";
import type { RemoteArtifactShareRecord } from "./remoteControlStore.js";

export const ARTIFACT_READ_TIMEOUT_MS = 20_000;

export type SuggestionStatus = "pending" | "applied" | "discarded" | "stale" | "expired" | "failed";

export interface ArtifactSuggestion {
  id: string;
  shareId: string;
  deviceId: string;
  status: SuggestionStatus;
  at: number;
  message?: string;
}

export interface RemoteArtifactListEntry {
  id: string;
  title: string;
  kind: RemoteArtifactShareRecord["kind"];
  version: string;
  access: RemoteArtifactShareRecord["access"];
  sharedAt: number;
}

/**
 * The shares after the owner's create or update. Invalid input, unknown devices or a full list
 * throw before anything changes. Pure.
 */
export function upsertArtifactShare(
  shares: readonly RemoteArtifactShareRecord[],
  input: unknown,
  pairedDeviceIds: readonly string[],
  now: number,
  createId: () => string = randomUUID,
): { shares: RemoteArtifactShareRecord[]; share: RemoteArtifactShareRecord } {
  const parsed = remoteArtifactShareInputSchema.safeParse(input);
  if (!parsed.success) throw new Error("That artifact cannot be shared.");
  const deviceIds = [...new Set(parsed.data.deviceIds)];
  if (deviceIds.some((id) => !pairedDeviceIds.includes(id))) throw new Error("Choose paired devices only.");
  const existing = shares.find((share) => sameRemoteArtifact(share, parsed.data));
  if (!existing && shares.length >= REMOTE_ARTIFACT_MAX_SHARES) {
    throw new Error(`At most ${REMOTE_ARTIFACT_MAX_SHARES} artifacts can be shared. Stop sharing one first.`);
  }
  const share: RemoteArtifactShareRecord = {
    id: existing?.id ?? createId(),
    workspace: parsed.data.workspace,
    remote: parsed.data.remote,
    taskId: parsed.data.taskId,
    artifactId: parsed.data.artifactId,
    versionHash: parsed.data.versionHash,
    title: parsed.data.title,
    projectName: parsed.data.projectName,
    kind: parsed.data.kind,
    access: parsed.data.access,
    deviceIds,
    sharedAt: existing?.sharedAt ?? now,
    updatedAt: now,
  };
  return { shares: existing ? shares.map((item) => (item.id === existing.id ? share : item)) : [...shares, share], share };
}

/** The shares without a device; a share left without devices is removed. Pure. */
export function withoutDevice(shares: readonly RemoteArtifactShareRecord[], deviceId: string): RemoteArtifactShareRecord[] {
  return shares
    .map((share) => (share.deviceIds.includes(deviceId) ? { ...share, deviceIds: share.deviceIds.filter((id) => id !== deviceId) } : share))
    .filter((share) => share.deviceIds.length > 0);
}

/** The share a device may use, or null (unknown and not-shared ids look the same). Pure. */
export function shareForDevice(shares: readonly RemoteArtifactShareRecord[], shareId: string, deviceId: string): RemoteArtifactShareRecord | null {
  const share = shares.find((candidate) => candidate.id === shareId);
  return share && share.deviceIds.includes(deviceId) ? share : null;
}

export function listForDevice(shares: readonly RemoteArtifactShareRecord[], deviceId: string): RemoteArtifactListEntry[] {
  return shares
    .filter((share) => share.deviceIds.includes(deviceId))
    .map((share) => ({ id: share.id, title: share.title, kind: share.kind, version: share.versionHash, access: share.access, sharedAt: share.sharedAt }));
}

export type ArtifactReadAnswer =
  | { kind: "notShared" }
  | { kind: "unavailable"; message: string }
  | {
      kind: "ok";
      body: RemoteArtifactListEntry & { text: string; suggestions: Array<{ id: string; status: SuggestionStatus; at: number; message?: string }> };
    };

export type ArtifactSuggestAnswer =
  | { kind: "notShared" }
  | { kind: "viewOnly" }
  | { kind: "conflict" }
  | { kind: "limited" }
  | { kind: "pending"; suggestionId: string };

const STATUS_OF: Record<RelayArtifactResult["outcome"], SuggestionStatus> = {
  applied: "applied",
  done: "applied",
  discarded: "discarded",
  refused: "discarded",
  stale: "stale",
  failed: "failed",
};

/** Suggestions waiting for the owner, and their answers, per share. Memory only. */
export class RemoteArtifactSuggestions {
  private readonly byShare = new Map<string, ArtifactSuggestion[]>();

  constructor(
    private readonly deps: {
      relay: RemoteControlRelay;
      now(): number;
      shares(): readonly RemoteArtifactShareRecord[];
      /** Moves a share to the version an applied suggestion created (only if it still exists). */
      onApplied(shareId: string, versionHash: string): Promise<void>;
      onSettled(entry: { device: string; title: string; status: SuggestionStatus }): Promise<void>;
      timeoutMs?: number;
    },
  ) {}

  forShare(shareId: string, deviceId: string): Array<{ id: string; status: SuggestionStatus; at: number; message?: string }> {
    return (this.byShare.get(shareId) ?? [])
      .filter((suggestion) => suggestion.deviceId === deviceId)
      .map(({ id, status, at, message }) => ({ id, status, at, ...(message ? { message } : {}) }));
  }

  /** Drops every suggestion (remote control turned off; a restart starts with none). */
  clear(): void {
    this.byShare.clear();
  }

  dropShare(shareId: string): void {
    this.byShare.delete(shareId);
  }

  suggest(share: RemoteArtifactShareRecord, request: RemoteArtifactSuggestionRequest, device: { id: string; name: string }): ArtifactSuggestAnswer {
    if (share.access !== "suggest") return { kind: "viewOnly" };
    if (request.baseVersion !== share.versionHash) return { kind: "conflict" };
    const list = this.byShare.get(share.id) ?? [];
    if (list.filter((item) => item.status === "pending").length >= 3) return { kind: "limited" };
    const suggestion: ArtifactSuggestion = { id: randomUUID(), shareId: share.id, deviceId: device.id, status: "pending", at: this.deps.now() };
    this.byShare.set(share.id, [...list, suggestion].slice(-REMOTE_ARTIFACT_MAX_SUGGESTIONS_PER_SHARE));
    void this.deps.relay
      .requestArtifact(
        {
          kind: "suggest",
          requestId: suggestion.id,
          scope: { workspace: share.workspace, remote: share.remote, taskId: share.taskId, artifactId: share.artifactId, versionHash: share.versionHash },
          title: share.title,
          text: request.text,
          device,
        },
        this.deps.timeoutMs ?? REMOTE_ARTIFACT_SUGGESTION_TIMEOUT_MS,
      )
      .then(async (result) => {
        const timedOut = result.outcome === "failed" && /did not answer/u.test(result.message ?? "");
        suggestion.status = timedOut ? "expired" : STATUS_OF[result.outcome];
        if (result.message) suggestion.message = result.message.slice(0, 300);
        const stillShared = this.deps.shares().some((candidate) => candidate.id === share.id && candidate.deviceIds.includes(device.id));
        if (suggestion.status === "applied" && result.versionHash && stillShared) await this.deps.onApplied(share.id, result.versionHash);
        await this.deps.onSettled({ device: device.name, title: share.title, status: suggestion.status });
      });
    return { kind: "pending", suggestionId: suggestion.id };
  }
}
