// Run with: pnpm exec tsx --test packages/services/test/videoProjectHost.row1518.test.ts
// specs/video-creation.md, "Desktop": the Local Host's video project service runs the real
// `orvlet video` command (from source here) inside the project: create, shots, cues, consented
// references, provider choice, render as a job, verify, export, revoke, history and restore, path
// confinement and remote refusal. Needs ffmpeg.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createVideoProjectHost } from "../src/video-projects/videoProjectHost.js";
import type { VideoRenderJob } from "../src/video-projects/videoProjects.js";

const entry = resolve(import.meta.dirname, "../../../tests/support/orvlet-video-entry.ts");
// The project folder is the working directory, so the tsx loader is named by its resolved URL.
const program = () => ({ file: process.execPath, args: ["--import", import.meta.resolve("tsx"), entry], env: {} });

async function settle(host: ReturnType<typeof createVideoProjectHost>, target: { workspace: { workspacePath: string }; projectDir: string }, job: VideoRenderJob): Promise<VideoRenderJob> {
  let current = job;
  for (let i = 0; i < 300 && current.state === "running"; i += 1) {
    await new Promise((r) => setTimeout(r, 200));
    current = (await host.renderStatus({ ...target, jobId: job.jobId })) ?? current;
  }
  return current;
}

test("the desktop video project path runs the CLI and keeps its rules", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "video-host-")));
  const project = join(root, "project");
  await mkdir(join(project, "art"), { recursive: true });
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=teal:s=64x64", "-frames:v", "1", join(project, "art", "face.png")]);
  const host = createVideoProjectHost({ routesFile: () => join(root, "no-routes.json"), program });
  const target = { workspace: { workspacePath: project }, projectDir: "video" };
  const missing = await host.show(target);
  assert.equal(missing.ok, false);
  assert.match(missing.ok ? "" : missing.message, /video-project\.json/);
  const ok = async (result: Promise<{ ok: boolean; message: string }>) => {
    const r = await result;
    assert.ok(r.ok, JSON.stringify(r));
    return r;
  };
  await ok(host.change({ ...target, change: { kind: "init", title: "-Dash title", fps: 25, size: "160x96" } }));
  await ok(host.change({ ...target, change: { kind: "reference-add", file: "art/face.png", label: "Lead", license: "Made here, CC0", providers: ["orvlet-local-synthetic"], referenceKind: "likeness", allowShared: false, allowRemix: false } }));
  let shown = await ok(host.show(target)) as { data?: unknown };
  const ref = (shown.data as { references: { id: string }[] }).references[0]!.id;
  await ok(host.change({ ...target, change: { kind: "shot-add", color: "#ff0000", seconds: 1, prompt: "--not-an-option", references: [ref] } }));
  await ok(host.change({ ...target, change: { kind: "shot-add", color: "#00ff00", seconds: 0.6, prompt: "second" } }));
  shown = await ok(host.show(target)) as { data?: unknown };
  const view = shown.data as { title: string; shots: { id: string; prompt: string }[]; timeline: { totalFrames: number }; providers: { id: string }[] };
  assert.equal(view.title, "-Dash title");
  assert.equal(view.shots[0]!.prompt, "--not-an-option", "free text never becomes an option");
  assert.equal(view.timeline.totalFrames, 40);
  await ok(host.change({ ...target, change: { kind: "cue-add", shotId: view.shots[1]!.id, at: 0.2, seconds: 0.2, hz: 880, label: "ping" } }));

  const rendered = await settle(host, target, await host.startRender(target));
  assert.equal(rendered.state, "succeeded", JSON.stringify(rendered));
  const verify = await host.verify(target);
  assert.ok(verify.ok && (verify.data as { ok: boolean }).ok, JSON.stringify(verify));
  await ok(host.exportDraft({ ...target, out: "exports/film.mp4" }));
  assert.ok((await stat(join(project, "exports", "film.mp4"))).size > 0);

  // Revoking consent: the next render is refused visibly and keeps nothing.
  await ok(host.change({ ...target, change: { kind: "reference-revoke", id: ref } }));
  const refused = await settle(host, target, await host.startRender(target));
  assert.equal(refused.state, "failed");
  assert.match(refused.state === "failed" ? refused.code : "", /consent/);
  // An unknown provider is refused by the command; nothing is substituted.
  const unknown = await host.change({ ...target, change: { kind: "provider", providerId: "sora" } });
  assert.ok(unknown.ok);
  const show2 = await ok(host.show(target)) as { data?: unknown };
  assert.equal((show2.data as { provider: { usable: boolean; code: string } }).provider.code, "unknown-provider");

  const history = await ok(host.history(target)) as { data?: unknown };
  const revisions = (history.data as { revisions: { id: string }[] }).revisions;
  assert.ok(revisions.length >= 6);
  await ok(host.change({ ...target, change: { kind: "restore", revisionId: revisions[1]!.id } }));

  // Confinement and remote refusal.
  await symlink(tmpdir(), join(project, "out-link"));
  await assert.rejects(host.show({ ...target, projectDir: "../elsewhere" }), /inside the project/);
  await assert.rejects(host.show({ ...target, projectDir: "out-link/x" }), /outside the project/);
  await assert.rejects(host.exportDraft({ ...target, out: "/tmp/x.mp4" }), /inside the project/);
  await assert.rejects(host.change({ ...target, change: { kind: "reference-add", file: "../secret.png", label: "x", license: "x", providers: ["orvlet-local-synthetic"], referenceKind: "object", allowShared: false, allowRemix: false } }), /inside the project/);
  await assert.rejects(host.show({ workspace: { workspacePath: project, workspaceIdentity: "remote:docker:box:/p" }, projectDir: "video" }), /remote host/);
  assert.match(await readFile(join(project, "video", "video-project.json"), "utf8"), /-Dash title/);
  await rm(root, { recursive: true, force: true });
});
