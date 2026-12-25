// `orvlet video` (specs/video-creation.md): local multi-shot video and audio projects with a revision
// log, consented references and a synthetic scene renderer. A light command: local files and the
// user's ffmpeg only; no agent runtime, no network, no model.
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  computeVideoTimeline,
  createVideoProject,
  validateVideoProject,
  VIDEO_FPS_VALUES,
  videoTimelineFingerprint,
  VideoProjectError,
} from "@orvlet/shared/video-project";
import {
  addVideoAudioCue,
  addVideoReference,
  addVideoShot,
  moveVideoShot,
  remixVideoProject,
  removeVideoAudioCue,
  removeVideoShot,
  restoreVideoRevision,
  revokeVideoReference,
  setVideoDraftVisibility,
  setVideoProvider,
  setVideoShot,
} from "@orvlet/shared/video-project-edit";
import { checkVideoProviderSupport, LOCAL_SYNTHETIC_VIDEO_PROVIDER_ID, resolveVideoProvider } from "@orvlet/shared/video-providers";
import { runRenderGroup } from "./video-command-render.js";
import {
  discardRender,
  fail,
  frames,
  list,
  loadProject,
  loadRegistry,
  PROJECT_FILE,
  recordPath,
  saveProject,
  updateProject,
  VideoUsageError,
  type RenderRecord,
  type VideoCommandContext,
} from "./video-store.js";
import { sha256File, VideoRenderError } from "./video-render.js";

const MAX_REFERENCE_BYTES = 25 * 1024 * 1024;

const USAGE = `Usage: orvlet video <command> [options]   (see specs/video-creation.md)
  providers [--registry <file>] [--routes <file>] [--json]
                                               Provider availability on this machine (--routes: the
                                               movie command route file of local video models)
  init <dir> --title <t> [--fps 25] [--size 320x180] [--provider <id>]
  show <dir> [--registry <file>] [--routes <file>] [--json]   Timeline, validation and provider status
  shot add <dir> --color <#rrggbb> --seconds <n> [--prompt <t>] [--ref <ids>] [--at <n>]
  shot set <dir> <id> [--color <c>] [--seconds <n>] [--prompt <t>] [--ref <ids>]
  shot remove <dir> <id> | shot move <dir> <id> --to <n>
  cue add <dir> --shot <id> --at <seconds> --seconds <n> --hz <f> [--gain <0-1>] [--label <t>]
  cue remove <dir> <id>
  ref add <dir> --file <still image> --label <t> --license <text> --providers <ids> [--kind likeness|object|style] [--allow-shared] [--allow-remix]
  ref revoke <dir> <id>
  provider set <dir> <id>                      Explicit provider change (never automatic)
  visibility <dir> private|shared
  history <dir> | restore <dir> <revision>
  remix <dir> --to <newdir> [--revision <id>] [--title <t>]
  render <dir> [--registry <file>] [--routes <file>] [--json] Draft render of the head revision
  export <dir> --out <file.mp4> [--json]       Atomically publish the current draft
  verify <dir|file.mp4> [--dir <project>]      Inspect rendered frames, cuts and audio onsets
`;

export async function runVideoCommand(context: VideoCommandContext): Promise<number> {
  const [group, ...rest] = context.argv;
  if (!group || group === "--help" || group === "-h") {
    context.stdout.write(USAGE);
    return group ? 0 : 1;
  }
  const out = (text: string) => context.stdout.write(`${text}\n`);
  try {
    return await dispatch(context, group, rest, out);
  } catch (error) {
    const json = context.argv.includes("--json");
    if (error instanceof VideoUsageError) return fail(context, "usage", error.message, json);
    if (error instanceof VideoProjectError) return fail(context, error.code, error.message, json);
    if (error instanceof VideoRenderError) return fail(context, error.code, error.message, json);
    if (error instanceof SyntaxError) return fail(context, "invalid-project", "A JSON file could not be read.", json);
    throw error;
  }
}

const COMMON = {
  json: { type: "boolean" },
  registry: { type: "string" },
} as const;

async function dispatch(context: VideoCommandContext, group: string, rest: string[], out: (text: string) => void): Promise<number> {
  const parse = <T extends Record<string, { type: "string" | "boolean" }>>(args: string[], options: T) => {
    try {
      return parseArgs({ args, options: { ...COMMON, ...options }, allowPositionals: true, strict: true });
    } catch (error) {
      throw new VideoUsageError(error instanceof Error ? error.message : String(error));
    }
  };
  const dirOf = (value: string | undefined) => {
    if (!value) throw new VideoUsageError("A project directory is required.");
    return resolve(context.cwd, value);
  };
  const now = () => new Date();

  if (group === "providers") {
    const { values } = parse(rest, { routes: { type: "string" } });
    const { providers } = await loadRegistry(context, values.registry as string | undefined, values.routes as string | undefined);
    if (values.json) out(JSON.stringify(providers, null, 2));
    else for (const p of providers) out(`${p.id}  ${p.status}  ${p.label}${p.notice ? `  (${p.notice})` : ""}`);
    return 0;
  }

  if (group === "init") {
    const { values, positionals } = parse(rest, { title: { type: "string" }, fps: { type: "string" }, size: { type: "string" }, provider: { type: "string" } });
    const directory = dirOf(positionals[0]);
    const fps = Number(values.fps ?? 25);
    if (!(VIDEO_FPS_VALUES as readonly number[]).includes(fps)) throw new VideoUsageError(`--fps must be one of ${VIDEO_FPS_VALUES.join(", ")}.`);
    const match = /^(\d+)x(\d+)$/u.exec(String(values.size ?? "320x180"));
    if (!match) throw new VideoUsageError("--size must look like 320x180.");
    if (!values.title) throw new VideoUsageError("--title is required.");
    await mkdir(directory, { recursive: true });
    if (await stat(join(directory, PROJECT_FILE)).then(() => true, () => false)) {
      throw new VideoUsageError(`${join(directory, PROJECT_FILE)} already exists; it was not changed.`);
    }
    const project = createVideoProject({
      id: randomUUID(),
      title: values.title as string,
      fps: fps as (typeof VIDEO_FPS_VALUES)[number],
      width: Number(match[1]),
      height: Number(match[2]),
      providerId: (values.provider as string | undefined) ?? LOCAL_SYNTHETIC_VIDEO_PROVIDER_ID,
      now: now(),
    });
    await saveProject(directory, project);
    out(`Created ${join(directory, PROJECT_FILE)} (${project.fps} fps, ${project.width}x${project.height}, provider ${project.providerId}).`);
    return 0;
  }

  if (group === "show") {
    const { values, positionals } = parse(rest, { routes: { type: "string" } });
    const directory = dirOf(positionals[0]);
    const project = await loadProject(directory);
    const { providers } = await loadRegistry(context, values.registry as string | undefined, values.routes as string | undefined);
    const resolved = resolveVideoProvider(providers, project.providerId);
    const timeline = computeVideoTimeline(project);
    const issues = validateVideoProject(project);
    const providerIssues = resolved.ok ? checkVideoProviderSupport(project, resolved.provider) : [];
    const record = await readFile(recordPath(directory, project.headRevisionId), "utf8").then((t) => JSON.parse(t) as RenderRecord, () => undefined);
    const view = {
      title: project.title,
      id: project.id,
      head: project.headRevisionId,
      fingerprint: videoTimelineFingerprint(project),
      draftVisibility: project.draftVisibility,
      remixOf: project.remixOf ?? null,
      provider: { id: project.providerId, usable: resolved.ok, ...(resolved.ok ? {} : { code: resolved.code, message: resolved.message }) },
      timeline,
      references: project.references.map((r) => ({ id: r.id, label: r.label, kind: r.kind, consent: r.consent.state, providers: r.consent.providers, shared: r.consent.allowSharedDrafts, remix: r.consent.allowRemix })),
      issues: [...issues, ...providerIssues],
      draftRendered: !!record,
      // The editable project for a desktop timeline (specs/video-creation.md, "Desktop").
      fps: project.fps,
      width: project.width,
      height: project.height,
      shots: project.shots,
      audioCues: project.audioCues,
      providers: providers.map((p) => ({ id: p.id, label: p.label, status: p.status, ...(p.notice ? { notice: p.notice } : {}), generative: p.capabilities.generative })),
      draft: record ? { revisionId: record.revisionId, providerId: record.providerId, sha256: record.sha256, frames: record.frames, clips: record.clips?.length ?? 0 } : null,
    };
    if (values.json) out(JSON.stringify(view, null, 2));
    else {
      out(`${project.title}  [${project.id}]  head ${project.headRevisionId}  ${timeline.totalFrames} frames = ${timeline.totalSeconds.toFixed(3)} s at ${project.fps} fps`);
      out(`provider ${project.providerId}: ${resolved.ok ? "available" : `${resolved.code}: ${resolved.message}`}`);
      for (const s of timeline.shots) out(`  shot ${s.id}  frames ${s.startFrame}-${s.endFrame - 1}  ${s.startSeconds.toFixed(3)}-${s.endSeconds.toFixed(3)} s`);
      for (const c of timeline.cues) out(`  cue ${c.id} on ${c.shotId}  ${c.startSeconds.toFixed(3)}-${c.endSeconds.toFixed(3)} s  ${c.frequencyHz} Hz`);
      for (const r of view.references) out(`  reference ${r.id} ${r.label}: consent ${r.consent} for ${r.providers.join(",")}`);
      for (const i of view.issues) out(`  issue ${i.code}: ${i.message}`);
    }
    return 0;
  }

  if (group === "shot") {
    const [action, ...args] = rest;
    const { values, positionals } = parse(args, { color: { type: "string" }, seconds: { type: "string" }, prompt: { type: "string" }, ref: { type: "string" }, at: { type: "string" }, to: { type: "string" } });
    const directory = dirOf(positionals[0]);
    const id = positionals[1];
    const project = await updateProject(directory, (current) => {
      if (action === "add") {
        if (!values.color) throw new VideoUsageError("--color is required.");
        return addVideoShot(current, {
          color: values.color as string,
          durationFrames: frames(current, values.seconds as string | undefined, "--seconds"),
          ...(values.prompt !== undefined ? { prompt: values.prompt as string } : {}),
          ...(values.ref !== undefined ? { referenceIds: list(values.ref as string) } : {}),
          ...(values.at !== undefined ? { position: Number(values.at) } : {}),
        }, now());
      }
      if (!id) throw new VideoUsageError("A shot id is required.");
      if (action === "set") {
        return setVideoShot(current, id, {
          ...(values.color !== undefined ? { color: values.color as string } : {}),
          ...(values.seconds !== undefined ? { durationFrames: frames(current, values.seconds as string, "--seconds") } : {}),
          ...(values.prompt !== undefined ? { prompt: values.prompt as string } : {}),
          ...(values.ref !== undefined ? { referenceIds: list(values.ref as string) } : {}),
        }, now());
      }
      if (action === "remove") return removeVideoShot(current, id, now());
      if (action === "move") return moveVideoShot(current, id, Number(values.to), now());
      throw new VideoUsageError("shot needs add, set, remove or move.");
    });
    out(`Revision ${project.headRevisionId}: ${project.revisions.at(-1)!.summary}.`);
    return 0;
  }

  if (group === "cue") {
    const [action, ...args] = rest;
    const { values, positionals } = parse(args, { shot: { type: "string" }, at: { type: "string" }, seconds: { type: "string" }, hz: { type: "string" }, gain: { type: "string" }, label: { type: "string" } });
    const directory = dirOf(positionals[0]);
    const project = await updateProject(directory, (current) => {
      if (action === "add") {
        if (!values.shot) throw new VideoUsageError("--shot is required.");
        const offset = values.at === "0" ? 0 : frames(current, values.at as string | undefined, "--at");
        return addVideoAudioCue(current, {
          shotId: values.shot as string,
          offsetFrames: offset,
          durationFrames: frames(current, values.seconds as string | undefined, "--seconds"),
          frequencyHz: Number(values.hz),
          ...(values.gain !== undefined ? { gain: Number(values.gain) } : {}),
          ...(values.label !== undefined ? { label: values.label as string } : {}),
        }, now());
      }
      if (action === "remove") {
        if (!positionals[1]) throw new VideoUsageError("A cue id is required.");
        return removeVideoAudioCue(current, positionals[1], now());
      }
      throw new VideoUsageError("cue needs add or remove.");
    });
    out(`Revision ${project.headRevisionId}: ${project.revisions.at(-1)!.summary}.`);
    return 0;
  }

  if (group === "ref") {
    const [action, ...args] = rest;
    const { values, positionals } = parse(args, {
      file: { type: "string" }, label: { type: "string" }, license: { type: "string" }, providers: { type: "string" }, kind: { type: "string" },
      "allow-shared": { type: "boolean" }, "allow-remix": { type: "boolean" },
    });
    const directory = dirOf(positionals[0]);
    if (action === "revoke") {
      if (!positionals[1]) throw new VideoUsageError("A reference id is required.");
      const project = await updateProject(directory, (current) => revokeVideoReference(current, positionals[1] as string, now()));
      // Drafts made with the reference are stale the moment consent is withdrawn.
      for (const revision of project.revisions) await discardRender(directory, revision.id);
      out(`Revision ${project.headRevisionId}: ${project.revisions.at(-1)!.summary}. Rendered drafts were deleted.`);
      return 0;
    }
    if (action !== "add") throw new VideoUsageError("ref needs add or revoke.");
    if (!values.file || !values.label || !values.license) throw new VideoUsageError("--file, --label and --license are required.");
    const kind = (values.kind as string | undefined) ?? "object";
    if (!["likeness", "object", "style"].includes(kind)) throw new VideoUsageError("--kind must be likeness, object or style.");
    const source = resolve(context.cwd, values.file as string);
    const info = await stat(source).catch(() => undefined);
    if (!info?.isFile()) throw new VideoUsageError(`${values.file} is not a file.`);
    if (info.size > MAX_REFERENCE_BYTES) throw new VideoUsageError("A reference still is limited to 25 MiB.");
    const extension = source.slice(source.lastIndexOf(".")).toLowerCase();
    if (![".png", ".jpg", ".jpeg"].includes(extension)) throw new VideoUsageError("A reference must be a .png or .jpg still image.");
    const digest = await sha256File(source);
    const project = await updateProject(directory, (current) =>
      addVideoReference(current, {
        label: values.label as string,
        kind: kind as "likeness" | "object" | "style",
        sourceName: basename(source),
        sha256: digest,
        license: values.license as string,
        providers: list(values.providers as string | undefined),
        allowSharedDrafts: !!values["allow-shared"],
        allowRemix: !!values["allow-remix"],
      }, now()),
    );
    const added = project.references.at(-1)!;
    // The still is kept inside the project so the render is reproducible; it is not uploaded anywhere.
    await mkdir(join(directory, "references"), { recursive: true });
    await copyFile(source, join(directory, "references", `${added.id}${extension}`));
    out(`Revision ${project.headRevisionId}: reference ${added.id} added with consent for ${added.consent.providers.join(", ")}.`);
    return 0;
  }

  if (group === "provider" && rest[0] === "set") {
    const { positionals } = parse(rest.slice(1), {});
    const directory = dirOf(positionals[0]);
    if (!positionals[1]) throw new VideoUsageError("A provider id is required.");
    const project = await updateProject(directory, (current) => setVideoProvider(current, positionals[1] as string, now()));
    out(`Provider is ${project.providerId} (revision ${project.headRevisionId}).`);
    return 0;
  }

  if (group === "visibility") {
    const { positionals } = parse(rest, {});
    const directory = dirOf(positionals[0]);
    const value = positionals[1];
    if (value !== "private" && value !== "shared") throw new VideoUsageError("Visibility must be private or shared.");
    const project = await updateProject(directory, (current) => setVideoDraftVisibility(current, value, now()));
    out(`Draft visibility is ${project.draftVisibility}.`);
    return 0;
  }

  if (group === "history") {
    const { values, positionals } = parse(rest, {});
    const project = await loadProject(dirOf(positionals[0]));
    if (values.json) out(JSON.stringify({ head: project.headRevisionId, remixOf: project.remixOf ?? null, revisions: project.revisions.map(({ snapshot: _snapshot, ...r }) => r) }, null, 2));
    else {
      if (project.remixOf) out(`remix of ${project.remixOf.projectId} at ${project.remixOf.revisionId}`);
      for (const r of project.revisions) out(`${r.id}${r.id === project.headRevisionId ? "*" : " "} ${r.createdAt}  ${r.operation.padEnd(17)} ${r.summary}  [${r.fingerprint}]`);
    }
    return 0;
  }

  if (group === "restore") {
    const { positionals } = parse(rest, {});
    const directory = dirOf(positionals[0]);
    if (!positionals[1]) throw new VideoUsageError("A revision id is required.");
    const project = await updateProject(directory, (current) => restoreVideoRevision(current, positionals[1] as string, now()));
    out(`Revision ${project.headRevisionId}: ${project.revisions.at(-1)!.summary}.`);
    return 0;
  }

  if (group === "remix") {
    const { positionals, values } = parse(rest, { to: { type: "string" }, revision: { type: "string" }, title: { type: "string" } });
    const directory = dirOf(positionals[0]);
    if (!values.to) throw new VideoUsageError("--to <new directory> is required.");
    const target = resolve(context.cwd, values.to as string);
    if (await stat(join(target, PROJECT_FILE)).then(() => true, () => false)) throw new VideoUsageError(`${target} already holds a project.`);
    const source = await loadProject(directory);
    const remixed = remixVideoProject(source, {
      newId: randomUUID(),
      ...(values.title !== undefined ? { title: values.title as string } : {}),
      ...(values.revision !== undefined ? { revisionId: values.revision as string } : {}),
      now: now(),
    });
    await mkdir(join(target, "references"), { recursive: true });
    for (const reference of remixed.references) {
      const extension = reference.sourceName.slice(reference.sourceName.lastIndexOf("."));
      await copyFile(join(directory, "references", `${reference.id}${extension}`), join(target, "references", `${reference.id}${extension}`)).catch(() => undefined);
    }
    await saveProject(target, remixed);
    out(`Remixed ${source.id} at ${remixed.remixOf!.revisionId} into ${join(target, PROJECT_FILE)}.`);
    return 0;
  }

  if (group === "render" || group === "export" || group === "verify") {
    return await runRenderGroup(context, group, rest, out, { parse, dirOf, now });
  }
  throw new VideoUsageError(`Unknown video command "${group}".\n${USAGE}`);
}
