// Render, export and verify groups of `orvlet video` (specs/video-creation.md, "Consent and
// revocation"): admission, consent re-checks, stale-draft defenses and atomic publication.
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { atomicWritePrivateTextFile } from "@orvlet/shared/node";
import {
  usedReferences,
  validateVideoProject,
  videoTimelineFingerprint,
  type VideoProject,
} from "@orvlet/shared/video-project";
import {
  checkVideoProviderSupport,
  evaluateVideoConsent,
  LOCAL_SYNTHETIC_VIDEO_PROVIDER_ID,
  resolveVideoProvider,
  type VideoProviderDescriptor,
} from "@orvlet/shared/video-providers";
import {
  discardRender,
  draftPath,
  fail,
  loadProject,
  loadRegistry,
  recordPath,
  referencePathsFor,
  renderDir,
  VideoUsageError,
  type RenderRecord,
  type VideoCommandContext,
} from "./video-store.js";
import type { CommandRouteConfig } from "@orvlet/shared/movie-command-routes";
import { renderGenerativeVideo } from "./video-generative.js";
import { exportHdr } from "./video-hdr-export.js";
import {
  detectVideoTools,
  renderSyntheticVideo,
  sha256File,
  verifyRenderedVideo,
  VideoRenderError,
  type VideoTools,
} from "./video-render.js";

export interface VideoGroupHelpers {
  parse: (
    args: string[],
    options: Record<string, { type: "string" | "boolean" }>,
  ) => { values: Record<string, string | boolean | undefined>; positionals: string[] };
  dirOf: (value: string | undefined) => string;
  now: () => Date;
}

/** Everything that must hold before a render is started or a draft is published. */
async function admitUse(
  context: VideoCommandContext,
  directory: string,
  project: VideoProject,
  registryFile: string | undefined,
  purpose: "generate" | "export",
  routesFile?: string,
): Promise<{ provider: VideoProviderDescriptor; tools: VideoTools; route?: CommandRouteConfig } | { error: { code: string; message: string } }> {
  const { providers, tools, routes } = await loadRegistry(context, registryFile, routesFile);
  const resolved = resolveVideoProvider(providers, project.providerId);
  if (!resolved.ok) return { error: { code: resolved.code, message: resolved.message } };
  const route = resolved.provider.executor?.kind === "command-route" ? routes.get(resolved.provider.executor.routeId) : undefined;
  if (resolved.provider.id !== LOCAL_SYNTHETIC_VIDEO_PROVIDER_ID && !route) {
    return { error: { code: "provider-no-executor", message: `Provider "${resolved.provider.id}" is listed but this build has no executor for it; nothing was sent and no other provider was used.` } };
  }
  const issues = [...validateVideoProject(project), ...checkVideoProviderSupport(project, resolved.provider)];
  if (issues.length > 0) return { error: { code: issues[0]!.code, message: issues.map((i) => i.message).join(" ") } };
  const blocks = evaluateVideoConsent(project, { providerId: project.providerId, purpose });
  if (blocks.length > 0) return { error: { code: "consent-" + blocks[0]!.reason, message: blocks.map((b) => b.message).join(" ") } };
  for (const reference of usedReferences(project)) {
    const path = (await referencePathsFor(directory, project)).get(reference.id) as string;
    let digest: string;
    try {
      digest = await sha256File(path);
    } catch {
      return { error: { code: "reference-missing", message: `Reference ${reference.id} file is missing from ${dirname(path)}.` } };
    }
    if (digest !== reference.sha256) {
      return { error: { code: "reference-changed", message: `Reference ${reference.id} changed since consent was recorded; remove and re-add it.` } };
    }
  }
  if (!tools) return { error: { code: "provider-unavailable", message: "ffmpeg or ffprobe is not available." } };
  return { provider: resolved.provider, tools, ...(route ? { route } : {}) };
}

export async function runRenderGroup(
  context: VideoCommandContext,
  group: "render" | "export" | "verify",
  rest: string[],
  out: (text: string) => void,
  helpers: VideoGroupHelpers,
): Promise<number> {
  const { parse, dirOf, now } = helpers;
  if (group === "render") {
    const { values, positionals } = parse(rest, { routes: { type: "string" } });
    const json = !!values.json;
    const directory = dirOf(positionals[0]);
    const project = await loadProject(directory);
    const admitted = await admitUse(context, directory, project, values.registry as string | undefined, "generate", values.routes as string | undefined);
    if ("error" in admitted) return fail(context, admitted.error.code, admitted.error.message, json);
    await mkdir(renderDir(directory), { recursive: true });
    const revisionId = project.headRevisionId;
    await discardRender(directory, revisionId);
    const paths = await referencePathsFor(directory, project);
    const output = draftPath(directory, revisionId);
    // Consent is checked again right before the output is kept: it may be revoked during the render.
    const beforeCommit = async () => {
        await context.beforeCommitHook?.();
        const latest = await loadProject(directory);
        const blocks = evaluateVideoConsent(latest, { providerId: latest.providerId, purpose: "generate" });
        if (blocks.length > 0 || latest.headRevisionId !== revisionId) {
          throw new VideoRenderError(
            blocks.length > 0 ? "consent-revoked-during-render" : "project-changed-during-render",
            blocks.length > 0 ? `${blocks.map((b) => b.message).join(" ")} Stale output discarded.` : "The project changed while rendering. Stale output discarded.",
          );
        }
    };
    const result: { sha256: string; frames: number; seconds: number; clips?: { shotId: string; file: string; sha256: string; cached: boolean }[] } = admitted.route
      ? await renderGenerativeVideo({
          project,
          directory,
          provider: admitted.provider,
          route: admitted.route,
          referencePaths: paths,
          referenceHashes: new Map(usedReferences(project).map((reference) => [reference.id, reference.sha256])),
          tools: admitted.tools,
          outputPath: output,
          env: context.env,
          ...(context.signal ? { signal: context.signal } : {}),
          beforeCommit,
          onProgress: (message) => context.stderr.write(`${message}\n`),
        })
      : await renderSyntheticVideo({
          project,
          referencePaths: paths,
          tools: admitted.tools,
          outputPath: output,
          ...(context.signal ? { signal: context.signal } : {}),
          beforeCommit,
        });
    const record: RenderRecord = {
      revisionId,
      fingerprint: videoTimelineFingerprint(project),
      providerId: project.providerId,
      file: basename(output),
      sha256: result.sha256,
      frames: result.frames,
      references: usedReferences(project).map((r) => ({ id: r.id, sha256: r.sha256 })),
      renderedAt: now().toISOString(),
      ...(result.clips ? { clips: result.clips.map((clip) => ({ ...clip, file: basename(clip.file) })) } : {}),
    };
    await atomicWritePrivateTextFile(recordPath(directory, revisionId), `${JSON.stringify(record, null, 2)}\n`);
    if (json) out(JSON.stringify({ ok: true, draft: output, ...record }, null, 2));
    else if (admitted.route) out(`Rendered draft ${output}: ${result.frames} frames, ${result.seconds.toFixed(3)} s (revision ${revisionId}) with ${admitted.provider.label}; the sound is Orvlet's cue mix.`);
    else out(`Rendered draft ${output}: ${result.frames} frames, ${result.seconds.toFixed(3)} s (revision ${revisionId}). This is a synthetic scene render, not generated video.`);
    return 0;
  }

  if (group === "export") {
    const { values, positionals } = parse(rest, { out: { type: "string" }, hdr: { type: "string" }, "peak-nits": { type: "string" } });
    const json = !!values.json;
    const directory = dirOf(positionals[0]);
    if (!values.out) throw new VideoUsageError("--out <file.mp4> is required.");
    const destination = resolve(context.cwd, values.out as string);
    const project = await loadProject(directory);
    const blocks = evaluateVideoConsent(project, { providerId: project.providerId, purpose: "export" });
    if (blocks.length > 0) {
      for (const revision of project.revisions) await discardRender(directory, revision.id);
      return fail(context, `consent-${blocks[0]!.reason}`, `${blocks.map((b) => b.message).join(" ")} Stale output discarded; nothing was exported.`, json);
    }
    const record = await readFile(recordPath(directory, project.headRevisionId), "utf8").then((t) => JSON.parse(t) as RenderRecord, () => undefined);
    if (!record) return fail(context, "stale-render", `No draft exists for revision ${project.headRevisionId}; run "orvlet video render" first.`, json);
    if (record.providerId !== project.providerId || record.fingerprint !== videoTimelineFingerprint(project)) {
      return fail(context, "stale-render", "The draft was rendered for a different provider or timeline; render again.", json);
    }
    const draft = draftPath(directory, record.revisionId);
    if ((await sha256File(draft).catch(() => "")) !== record.sha256) return fail(context, "stale-render", "The draft file no longer matches its render record; render again.", json);
    if (values.hdr !== undefined) {
      if (values.hdr !== "exr" && values.hdr !== "hlg") throw new VideoUsageError("--hdr must be exr or hlg.");
      const tools = await detectVideoTools(context.env);
      if (!tools.ffmpeg || !tools.ffprobe) return fail(context, "provider-unavailable", "ffmpeg and ffprobe are needed for HDR export.", json);
      const peak = values["peak-nits"] === undefined ? 1000 : Number(values["peak-nits"]);
      if (!Number.isFinite(peak) || peak < 203 || peak > 4000) throw new VideoUsageError("--peak-nits must be between 203 and 4000.");
      const summary = await exportHdr({ ffmpeg: tools.ffmpeg, ffprobe: tools.ffprobe, input: draft, destination, format: values.hdr, peakNits: peak, ...(context.signal ? { signal: context.signal } : {}) });
      const mib = (n: number) => `${(n / 1048576).toFixed(1)} MiB`;
      if (json) out(JSON.stringify({ ok: true, exported: destination, revisionId: record.revisionId, hdr: summary }, null, 2));
      else out(`Exported ${summary.frames} ${summary.format.toUpperCase()} frames to ${destination}. Peak memory ${mib(summary.peakRssBytes)} (encoder ${mib(summary.peakChildRssBytes)}); the whole clip would need ${mib(summary.wholeClipBytes)}.`);
      return 0;
    }
    await mkdir(dirname(destination), { recursive: true });
    const temporary = `${destination}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      await copyFile(draft, temporary);
      await rename(temporary, destination);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
    if (json) out(JSON.stringify({ ok: true, exported: destination, sha256: record.sha256, revisionId: record.revisionId }, null, 2));
    else out(`Exported ${destination} (revision ${record.revisionId}, sha256 ${record.sha256.slice(0, 16)}...).`);
    return 0;
  }

  if (group === "verify") {
    const { values, positionals } = parse(rest, { dir: { type: "string" } });
    const target = dirOf(positionals[0]);
    const isFile = target.endsWith(".mp4");
    const directory = isFile ? dirOf(values.dir as string | undefined) : target;
    const project = await loadProject(directory);
    const file = isFile ? target : draftPath(directory, project.headRevisionId);
    const detected = await detectVideoTools(context.env);
    if (!detected.ffmpeg || !detected.ffprobe) return fail(context, "provider-unavailable", "ffmpeg and ffprobe are needed to inspect media.", !!values.json);
    // A generative draft is checked against the clips its render record names.
    const record = await readFile(recordPath(directory, project.headRevisionId), "utf8").then((t) => JSON.parse(t) as RenderRecord, () => undefined);
    const clips = record?.clips?.map((clip) => resolve(renderDir(directory), "clips", clip.file));
    const report = await verifyRenderedVideo(project, file, { ffmpeg: detected.ffmpeg, ffprobe: detected.ffprobe }, clips);
    if (values.json) out(JSON.stringify(report, null, 2));
    else {
      for (const check of report.checks) out(`${check.ok ? "ok  " : "FAIL"} ${check.name}: ${check.detail}`);
      out(report.ok ? "Verified: the rendered file matches the project timeline." : "The rendered file does NOT match the project timeline.");
    }
    return report.ok ? 0 : 2;
  }
  throw new VideoUsageError(`Unknown video command "${group}".`);
}
