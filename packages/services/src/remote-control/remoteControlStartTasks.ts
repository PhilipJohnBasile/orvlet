// Starting tasks from a paired device, Main's part (specs/remote-control.md, "Starting tasks from a
// paired device"): the allowlist rules, what a device may choose from, the per-device rate limit
// and Main's check before a start is relayed. The window re-validates and sends createSession;
// Main never owns task state. Electron-free.
import { randomUUID } from "node:crypto";
import {
  remoteControlStartProjectsInputSchema,
  type ProjectPrefsEntry,
  type RemoteControlActivityEntry,
  remoteStartTargetProblem,
  sameRemoteStartTarget,
  type RemoteControlStartProject,
  type RemoteControlStartRequest,
  type RemoteStartTarget,
} from "@orvlet/shared";
import type { RemoteStartAnswer, RemoteStartOptions, RemoteStartProjectIcon } from "./remoteControlHttp.js";
import type { RemoteControlRelay, RelayStartResult } from "./remoteControlRelay.js";
import type { RemoteUploadFiles } from "./remoteControlUploads.js";

/** Per device: at most this many task starts in START_WINDOW_MS, and one at a time. */
export const START_LIMIT = 5;
export const START_WINDOW_MS = 10 * 60_000;

/**
 * The validated allowlist. Throws (changing nothing) for an invalid list; keeps the id of an entry
 * whose workspace and remote flag did not change.
 */
export function normalizeStartProjects(
  input: unknown,
  existing: readonly RemoteControlStartProject[],
): RemoteControlStartProject[] {
  const parsed = remoteControlStartProjectsInputSchema.safeParse(input);
  if (!parsed.success) throw new Error("The projects for new tasks are not valid.");
  const next: RemoteControlStartProject[] = [];
  for (const entry of parsed.data) {
    const problem = remoteStartTargetProblem(entry);
    if (problem) throw new Error(problem);
    if (next.some((candidate) => sameRemoteStartTarget(candidate, entry))) continue;
    const kept = existing.find((candidate) => sameRemoteStartTarget(candidate, entry));
    next.push({ id: kept?.id ?? randomUUID(), workspace: entry.workspace, remote: entry.remote, name: entry.name });
  }
  return next;
}

/** An image icon only travels as a small raster data URL; anything else falls back to the page's monogram. */
const PHONE_IMAGE_ICON = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/u;
export const PHONE_IMAGE_ICON_MAX_CHARS = 120_000;
function phoneIconFor(icon: ProjectPrefsEntry["icon"]): RemoteStartProjectIcon | undefined {
  if (!icon) return undefined;
  if (icon.kind !== "image") return icon;
  return icon.dataUrl.length <= PHONE_IMAGE_ICON_MAX_CHARS && PHONE_IMAGE_ICON.test(icon.dataUrl) ? icon : undefined;
}

/** Allowed projects some window reports open, and the models; never a path or an identity. */
export function buildStartOptions(
  allowlist: readonly RemoteControlStartProject[],
  relay: Pick<RemoteControlRelay, "startOwnerOf" | "models">,
  prefs?: Record<string, ProjectPrefsEntry>,
): RemoteStartOptions {
  const open = allowlist.filter((entry) => relay.startOwnerOf(entry) !== null);
  const projects = open
    .filter((entry) => prefs?.[entry.workspace]?.archived !== true)
    .map((entry) => {
      const pref = prefs?.[entry.workspace];
      const icon = phoneIconFor(pref?.icon);
      return {
        id: entry.id,
        name: entry.name,
        remote: entry.remote,
        ...(pref?.pinned ? { pinned: true as const } : {}),
        ...(icon ? { icon } : {}),
      };
    })
    .sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true));
  const models =
    projects.length === 0
      ? []
      : relay.models().map((model) => ({
          provider: model.provider,
          model: model.model,
          label: model.providerName ? `${model.model} (${model.providerName})` : model.model,
        }));
  return { projects, models, mode: "ask" };
}

/** One start at a time per device, and at most START_LIMIT in START_WINDOW_MS. In memory only. */
export class RemoteControlStartLimiter {
  private readonly inFlight = new Set<string>();
  private readonly history = new Map<string, number[]>();

  /** Counts a start; returns why it is refused, or null and the caller must call `finish`. */
  admit(deviceId: string, now: number): string | null {
    if (this.inFlight.has(deviceId)) return "A task start from this device is still in progress.";
    const recent = (this.history.get(deviceId) ?? []).filter((at) => at > now - START_WINDOW_MS);
    if (recent.length >= START_LIMIT) {
      this.history.set(deviceId, recent);
      return "Too many tasks were started from this device. Try again later.";
    }
    recent.push(now);
    this.history.set(deviceId, recent);
    this.inFlight.add(deviceId);
    return null;
  }

  finish(deviceId: string): void {
    this.inFlight.delete(deviceId);
  }

  reset(): void {
    this.history.clear();
  }
}

/** Main's check, then the relay to the owning window (specs step 2 and 3). */
export function relayStart(
  entry: RemoteControlStartProject | undefined,
  request: RemoteControlStartRequest,
  device: { id: string; name: string },
  relay: Pick<RemoteControlRelay, "startOwnerOf" | "models" | "start">,
  files?: readonly RemoteUploadFiles[],
): Promise<RelayStartResult> {
  if (!entry) {
    return Promise.resolve({ outcome: "refused", message: "This project does not allow new tasks from paired devices." });
  }
  const target: RemoteStartTarget = { workspace: entry.workspace, remote: entry.remote };
  const owner = relay.startOwnerOf(target);
  if (owner === null) return Promise.resolve({ outcome: "refused", message: "Open this project on your Mac first." });
  const model = request.model;
  if (model && !relay.models(owner).some((candidate) => candidate.provider === model.provider && candidate.model === model.model)) {
    return Promise.resolve({ outcome: "refused", message: "That model is not available on your Mac." });
  }
  return relay.start(
    { ...target, prompt: request.prompt.trim(), ...(model ? { model } : {}), ...(files?.length ? { files: [...files] } : {}), device },
    owner,
  );
}

export interface RemoteStartContext {
  isPaired(deviceId: string): boolean;
  allowlist(): readonly RemoteControlStartProject[];
  limiter: RemoteControlStartLimiter;
  relay: Pick<RemoteControlRelay, "startOwnerOf" | "models" | "start">;
  /** Resolves completed, owned uploads to local files; null when any is missing or incomplete (row 3161). */
  resolveUploads?(deviceId: string, uploadIds: readonly string[]): Promise<RemoteUploadFiles[] | null>;
  logger: { info: (...args: unknown[]) => void };
  now(): number;
  record(entry: RemoteControlActivityEntry): Promise<void>;
}

/** A device's start request after the listener's checks: paired, rate limit, Main's check, audit. */
export async function runRemoteStart(
  request: RemoteControlStartRequest,
  device: { id: string; name: string },
  context: RemoteStartContext,
): Promise<RemoteStartAnswer> {
  if (!context.isPaired(device.id)) return { kind: "unpaired" };
  const limited = context.limiter.admit(device.id, context.now());
  if (limited) {
    context.logger.info(`[remote-control] ${device.name}: start refused by the rate limit`);
    return { kind: "limited", message: limited };
  }
  try {
    const entry = context.allowlist().find((candidate) => candidate.id === request.projectId);
    let files: RemoteUploadFiles[] | undefined;
    if (request.uploads?.length) {
      const resolved = entry ? await context.resolveUploads?.(device.id, request.uploads.map((upload) => upload.uploadId)) : undefined;
      if (entry && !resolved) {
        context.logger.info(`[remote-control] ${device.name}: start refused, an uploaded file is missing`);
        return { kind: "result", outcome: "refused", message: "The uploaded file is missing or incomplete. Choose it again." };
      }
      files = resolved ?? undefined;
    }
    const result = await relayStart(entry, request, device, context.relay, files);
    // Ids and the outcome only: the prompt is private.
    context.logger.info(`[remote-control] ${device.name}: start project=${entry?.id ?? "unknown"} outcome=${result.outcome}`);
    const done = result.outcome === "done";
    await context.record({
      at: context.now(),
      device: device.name,
      action: "start",
      ...(entry ? { taskTitle: entry.name.slice(0, 200) } : {}),
      outcome: result.outcome,
      ...(done && result.commandId ? { commandId: result.commandId } : {}),
    });
    return {
      kind: "result",
      outcome: result.outcome,
      ...(done && result.taskId ? { taskId: result.taskId } : {}),
      ...(result.message ? { message: result.message } : {}),
    };
  } finally {
    context.limiter.finish(device.id);
  }
}
