/**
 * Video provider descriptors, selection and consent evaluation (specs/video-creation.md,
 * "Providers and failure behavior" and "Consent and revocation"). Pure; no I/O.
 */
import { computeVideoTimeline, usedReferences, type VideoIssue, type VideoProject } from "./video-project.js";

export const LOCAL_SYNTHETIC_VIDEO_PROVIDER_ID = "orvlet-local-synthetic";

export interface VideoProviderCapabilities {
  maxShots: number;
  maxShotSeconds: number;
  maxTotalSeconds: number;
  audio: boolean;
  references: boolean;
  /** True only for a provider that interprets prompts with a generative model. */
  generative: boolean;
}

export interface VideoProviderDescriptor {
  id: string;
  label: string;
  status: "available" | "unavailable" | "retired";
  /** Why a provider is unavailable or retired; shown to the user verbatim. */
  notice?: string;
  capabilities: VideoProviderCapabilities;
  /**
   * How the shots are made when it is not the built-in synthetic renderer: a local video-model tool
   * the user declared as a command route (specs/movie-projects.md, "Command routes"). Absent means
   * the provider has no executor in this build.
   */
  executor?: { kind: "command-route"; routeId: string; model?: string };
}

/** The model name of Lightricks LTX-Video, as a command route declares it. */
export const LTX_VIDEO_MODEL_PATTERN = /^Lightricks\/LTX-Video/u;

/** What a command route declares about itself (from the user's route file; nothing is measured). */
export interface CommandVideoRouteFacts {
  id: string;
  label: string;
  kind: "local" | "external";
  maxClipSeconds: number;
  model?: string;
  traits: { videoModel: boolean; referenceImages: boolean; audio: boolean };
  /** Whether the route's executable exists and is executable. */
  executable: boolean;
}

/**
 * A local generative video provider backed by a command route (LTX-Video and other local video
 * models). Each shot is one clip of at most the route's clip length, made from the shot's prompt and,
 * when the route takes images, the shot's first consented reference as its first frame. Sound cues are
 * mixed by Orvlet over the clips, so a route without audio still renders the project's sound.
 * External command routes are not video providers: their uploads cannot be described by consent here.
 */
export function commandVideoProvider(route: CommandVideoRouteFacts): VideoProviderDescriptor | undefined {
  if (route.kind !== "local" || !route.traits.videoModel) return undefined;
  const ltx = route.model !== undefined && LTX_VIDEO_MODEL_PATTERN.test(route.model);
  return {
    id: route.id,
    label: `${route.label}${ltx ? " (LTX-Video, generative)" : " (generative)"}`,
    status: route.executable ? "available" : "unavailable",
    ...(route.executable ? {} : { notice: `The route's executable is missing; check movie-routes/v1/routes.json.` }),
    capabilities: {
      maxShots: 16,
      maxShotSeconds: route.maxClipSeconds,
      maxTotalSeconds: 16 * route.maxClipSeconds,
      audio: true,
      references: route.traits.referenceImages,
      generative: true,
    },
    executor: { kind: "command-route", routeId: route.id, ...(route.model ? { model: route.model } : {}) },
  };
}

export type VideoProviderResolution =
  | { ok: true; provider: VideoProviderDescriptor }
  | { ok: false; code: "unknown-provider" | "provider-retired" | "provider-unavailable"; message: string };

/** The built-in synthetic scene renderer; available only when ffmpeg and ffprobe were found. */
export function localSyntheticVideoProvider(toolsFound: { ffmpeg: boolean; ffprobe: boolean }): VideoProviderDescriptor {
  const missing = [!toolsFound.ffmpeg ? "ffmpeg" : "", !toolsFound.ffprobe ? "ffprobe" : ""].filter(Boolean);
  return {
    id: LOCAL_SYNTHETIC_VIDEO_PROVIDER_ID,
    label: "Local synthetic scene renderer (not a generative model)",
    status: missing.length === 0 ? "available" : "unavailable",
    ...(missing.length > 0 ? { notice: `${missing.join(" and ")} not found on PATH; install FFmpeg to render.` } : {}),
    capabilities: { maxShots: 64, maxShotSeconds: 60, maxTotalSeconds: 600, audio: true, references: true, generative: false },
  };
}

export function resolveVideoProvider(registry: readonly VideoProviderDescriptor[], providerId: string): VideoProviderResolution {
  const provider = registry.find((p) => p.id === providerId);
  if (!provider) {
    return {
      ok: false,
      code: "unknown-provider",
      message: `Provider "${providerId}" is not configured on this machine. Your project is unchanged and stays editable; no other provider was used.`,
    };
  }
  if (provider.status === "retired") {
    return {
      ok: false,
      code: "provider-retired",
      message: `Provider "${provider.id}" is retired${provider.notice ? `: ${provider.notice}` : "."} Generation is unavailable; your project stays editable and nothing was sent elsewhere.`,
    };
  }
  if (provider.status === "unavailable") {
    return { ok: false, code: "provider-unavailable", message: `Provider "${provider.id}" is unavailable${provider.notice ? `: ${provider.notice}` : "."}` };
  }
  return { ok: true, provider };
}

/** Limits and feature support of a project against a resolved provider. */
export function checkVideoProviderSupport(project: VideoProject, provider: VideoProviderDescriptor): VideoIssue[] {
  const issues: VideoIssue[] = [];
  const cap = provider.capabilities;
  const timeline = computeVideoTimeline(project);
  if (project.shots.length > cap.maxShots) {
    issues.push({ code: "provider-limit", message: `${provider.id} supports at most ${cap.maxShots} shots; the project has ${project.shots.length}.` });
  }
  for (const shot of project.shots) {
    if (shot.durationFrames / project.fps > cap.maxShotSeconds) {
      issues.push({ code: "provider-limit", message: `Shot ${shot.id} is ${(shot.durationFrames / project.fps).toFixed(2)} s; ${provider.id} allows ${cap.maxShotSeconds} s per shot.` });
    }
  }
  if (timeline.totalSeconds > cap.maxTotalSeconds) {
    issues.push({ code: "provider-limit", message: `The project is ${timeline.totalSeconds.toFixed(2)} s; ${provider.id} allows ${cap.maxTotalSeconds} s in total.` });
  }
  if (!cap.audio && project.audioCues.length > 0) {
    issues.push({ code: "provider-no-audio", message: `${provider.id} cannot render sound cues; remove ${project.audioCues.length} cue(s) or choose another provider.` });
  }
  if (!cap.references && usedReferences(project).length > 0) {
    issues.push({ code: "provider-no-references", message: `${provider.id} does not support references; no reference was sent to it.` });
  }
  return issues;
}

export interface VideoConsentBlock {
  referenceId: string;
  reason: "revoked" | "provider-not-consented" | "shared-not-allowed" | "remix-not-allowed";
  message: string;
}

/** References used by shots that the intended use is not consented for. */
export function evaluateVideoConsent(
  project: VideoProject,
  use: { providerId: string; purpose: "generate" | "export" | "share" | "remix" },
): VideoConsentBlock[] {
  const blocks: VideoConsentBlock[] = [];
  for (const ref of usedReferences(project)) {
    const name = `${ref.id} (${ref.label})`;
    if (ref.consent.state !== "granted") {
      blocks.push({ referenceId: ref.id, reason: "revoked", message: `Consent for reference ${name} was revoked${ref.consent.revokedAt ? ` at ${ref.consent.revokedAt}` : ""}.` });
      continue;
    }
    if ((use.purpose === "generate" || use.purpose === "export") && !ref.consent.providers.includes(use.providerId)) {
      blocks.push({ referenceId: ref.id, reason: "provider-not-consented", message: `Reference ${name} is not consented for provider ${use.providerId}.` });
    } else if (use.purpose === "share" && !ref.consent.allowSharedDrafts) {
      blocks.push({ referenceId: ref.id, reason: "shared-not-allowed", message: `Reference ${name} does not allow shared drafts.` });
    } else if (use.purpose === "remix" && !ref.consent.allowRemix) {
      blocks.push({ referenceId: ref.id, reason: "remix-not-allowed", message: `Reference ${name} does not allow remix.` });
    }
  }
  return blocks;
}
