// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/video-creation.row1518.test.ts
// Multi-shot video and audio creation (specs/video-creation.md, ledger row 1518): a synthetic scene
// keeps exact shot timing and audio onsets through revisions, restore, reopen, render and export, and
// revocation, retired or unknown providers and over-limit projects fail visibly. Needs ffmpeg.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { computeVideoTimeline, createVideoProject, parseVideoProject, secondsToFrames, VideoProjectError } from "@orvlet/shared/video-project";
import { remixVideoProject } from "@orvlet/shared/video-project-edit";
import { resolveVideoProvider, localSyntheticVideoProvider } from "@orvlet/shared/video-providers";
import { isLightCommandInvocation } from "../src/mcp-serve/invocation.ts";
import { runVideoCommand } from "../src/video-command.ts";

function capture() {
  let value = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      value += chunk.toString();
      callback();
    },
  });
  return { stream, text: () => value };
}

async function video(cwd: string, argv: string[], hook?: () => Promise<void>) {
  const out = capture();
  const err = capture();
  const code = await runVideoCommand({ argv, stdout: out.stream, stderr: err.stream, env: process.env, cwd, ...(hook ? { beforeCommitHook: hook } : {}) });
  return { code, out: out.text(), err: err.text() };
}

const exists = (path: string) => stat(path).then(() => true, () => false);

async function workspace() {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-video-"));
  // A licensed synthetic still generated here: a solid magenta square.
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=magenta:s=64x64", "-frames:v", "1", join(dir, "still.png")]);
  return dir;
}

test("pure rules: whole frames, timeline sums, consent and provider failures", () => {
  assert.equal(secondsToFrames(2, 25), 50);
  assert.throws(() => secondsToFrames(0.03, 25), /whole number of frames/u);
  const base = createVideoProject({ id: "project-0001", title: "T", fps: 25, width: 160, height: 90, providerId: "orvlet-local-synthetic" });
  assert.equal(base.revisions.length, 1);
  assert.equal(parseVideoProject(JSON.parse(JSON.stringify(base))).id, "project-0001");
  assert.throws(() => parseVideoProject({ ...base, fps: 29 }), VideoProjectError);
  const timeline = computeVideoTimeline({ fps: 25, shots: [{ id: "s1", prompt: "", color: "#ff0000", durationFrames: 25, referenceIds: [] }, { id: "s2", prompt: "", color: "#00ff00", durationFrames: 15, referenceIds: [] }], audioCues: [] });
  assert.equal(timeline.totalFrames, 40);
  assert.equal(timeline.shots[1]!.startFrame, 25);
  const tools = localSyntheticVideoProvider({ ffmpeg: true, ffprobe: true });
  const retired = { ...tools, id: "example-retired", status: "retired" as const, notice: "the service was shut down" };
  const unavailable = resolveVideoProvider([tools, retired], "example-retired");
  assert.equal(unavailable.ok, false);
  assert.equal(!unavailable.ok && unavailable.code, "provider-retired");
  const unknown = resolveVideoProvider([tools], "sora");
  assert.equal(!unknown.ok && unknown.code, "unknown-provider");
  const missing = localSyntheticVideoProvider({ ffmpeg: false, ffprobe: true });
  assert.equal(missing.status, "unavailable");
  // Nothing in the built-in registry names a discontinued hosted product as available.
  assert.ok(!/sora/iu.test(`${tools.id} ${tools.label}`));
});

test("remix records lineage in a new revision log", () => {
  let project = createVideoProject({ id: "project-0002", title: "T", fps: 25, width: 160, height: 90, providerId: "orvlet-local-synthetic" });
  assert.ok(project.revisions.length === 1);
  const remix = remixVideoProject(project, { newId: "project-0003" });
  assert.deepEqual(remix.remixOf, { projectId: "project-0002", revisionId: "r1" });
  assert.equal(remix.revisions.at(-1)!.operation, "remix");
  project = { ...project };
});

test("CLI: exact timing and audio sync survive revisions, restore, reopen, render and export", { timeout: 240_000 }, async () => {
  const dir = await workspace();
  const p = join(dir, "film");
  try {
    assert.equal((await video(dir, ["init", p, "--title", "Synthetic scene", "--fps", "25", "--size", "160x90"])).code, 0);
    assert.equal((await video(dir, ["shot", "add", p, "--color", "#ff0000", "--seconds", "1", "--prompt", "red opening"])).code, 0);
    assert.equal((await video(dir, ["shot", "add", p, "--color", "#00c800", "--seconds", "0.8", "--prompt", "green middle"])).code, 0);
    assert.equal((await video(dir, ["shot", "add", p, "--color", "#0000ff", "--seconds", "1.2", "--prompt", "blue end"])).code, 0);
    const notWhole = await video(dir, ["shot", "set", p, "s1", "--seconds", "0.03"]);
    assert.equal(notWhole.code, 2);
    assert.match(notWhole.err, /not-whole-frames/u);
    assert.equal((await video(dir, ["cue", "add", p, "--shot", "s2", "--at", "0.2", "--seconds", "0.4", "--hz", "880", "--label", "chime"])).code, 0);
    assert.equal((await video(dir, ["cue", "add", p, "--shot", "s3", "--at", "0", "--seconds", "0.2", "--hz", "440"])).code, 0);
    const past = await video(dir, ["cue", "add", p, "--shot", "s1", "--at", "0.8", "--seconds", "0.4", "--hz", "300"]);
    assert.equal(past.code, 2);
    assert.match(past.err, /cue-past-shot/u);
    // A revision that is later undone: lengthen the first shot, then restore the earlier timeline.
    assert.equal((await video(dir, ["shot", "set", p, "s1", "--seconds", "2"])).code, 0);
    const restored = await video(dir, ["restore", p, "r6"]);
    assert.equal(restored.code, 0, restored.err);
    const shown = JSON.parse((await video(dir, ["show", p, "--json"])).out);
    assert.equal(shown.timeline.totalFrames, 25 + 20 + 30);
    assert.deepEqual(shown.timeline.shots.map((s: { startFrame: number }) => s.startFrame), [0, 25, 45]);
    assert.equal(shown.issues.length, 0);
    const history = (await video(dir, ["history", p])).out;
    assert.match(history, /restore/u);

    const render = await video(dir, ["render", p, "--json"]);
    assert.equal(render.code, 0, render.err + render.out);
    const verify = await video(dir, ["verify", p, "--json"]);
    const report = JSON.parse(verify.out);
    assert.equal(verify.code, 0, verify.out);
    assert.equal(report.frames, 75);
    for (const name of ["frame-count", "fingerprint", "cue-c1", "cue-c2", "shot-s2-boundaries", "shot-s2-cut"]) {
      assert.ok(report.checks.find((c: { name: string; ok: boolean }) => c.name === name)?.ok, name);
    }

    const target = join(dir, "export", "scene.mp4");
    const exported = await video(dir, ["export", p, "--out", target]);
    assert.equal(exported.code, 0, exported.err);
    assert.ok(await exists(target));
    assert.deepEqual((await readdir(join(dir, "export"))).sort(), ["scene.mp4"]);
    const exportedReport = await video(dir, ["verify", target, "--dir", p]);
    assert.equal(exportedReport.code, 0, exportedReport.out);

    // Editing after the draft makes the old draft stale for export.
    assert.equal((await video(dir, ["shot", "set", p, "s2", "--seconds", "1"])).code, 0);
    const stale = await video(dir, ["export", p, "--out", join(dir, "export", "second.mp4")]);
    assert.equal(stale.code, 2);
    assert.match(stale.err, /stale-render/u);
    assert.equal((await video(dir, ["render", p])).code, 0);
    const second = await video(dir, ["verify", p, "--json"]);
    assert.equal(second.code, 0, second.out);
    assert.equal(JSON.parse(second.out).frames, 25 + 25 + 30);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI: reference consent, revocation (before, during, after render) and shared drafts", { timeout: 240_000 }, async () => {
  const dir = await workspace();
  const p = join(dir, "film");
  try {
    await video(dir, ["init", p, "--title", "Consent", "--fps", "25", "--size", "160x90"]);
    const added = await video(dir, ["ref", "add", p, "--file", "still.png", "--label", "Synthetic magenta square", "--license", "Generated for this test; no third-party rights", "--providers", "orvlet-local-synthetic", "--kind", "object"]);
    assert.equal(added.code, 0, added.err);
    assert.equal((await video(dir, ["ref", "add", p, "--file", "still.png", "--label", "x", "--license", "l", "--providers", ""])).code, 2);
    await video(dir, ["shot", "add", p, "--color", "#202020", "--seconds", "1", "--ref", "f1"]);
    await video(dir, ["cue", "add", p, "--shot", "s1", "--at", "0.2", "--seconds", "0.4", "--hz", "600"]);
    // Not shareable, not remixable until the owner grants it.
    const share = await video(dir, ["visibility", p, "shared"]);
    assert.equal(share.code, 2);
    assert.match(share.err, /consent-share/u);
    const remixDenied = await video(dir, ["remix", p, "--to", join(dir, "remix")]);
    assert.equal(remixDenied.code, 2);
    assert.match(remixDenied.err, /consent-remix/u);

    assert.equal((await video(dir, ["render", p])).code, 0);
    assert.equal((await video(dir, ["verify", p])).code, 0);
    // Revoked between render and export: export refuses and the stale draft is deleted.
    const out = join(dir, "out.mp4");
    await video(dir, ["ref", "revoke", p, "f1"]);
    const afterRevoke = await video(dir, ["export", p, "--out", out]);
    assert.equal(afterRevoke.code, 2);
    assert.match(afterRevoke.err, /revoked/u);
    assert.equal(await exists(out), false);
    assert.deepEqual(await readdir(join(dir, "film", "renders")), []);
    // Revoked before render.
    const blocked = await video(dir, ["render", p]);
    assert.equal(blocked.code, 2);
    assert.match(blocked.err, /consent-revoked/u);
    assert.deepEqual(await readdir(join(dir, "film", "renders")), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // Revoked while the renderer is running: the finished output is discarded.
  const dir2 = await workspace();
  const q = join(dir2, "film");
  try {
    await video(dir2, ["init", q, "--title", "During", "--fps", "25", "--size", "160x90"]);
    await video(dir2, ["ref", "add", q, "--file", "still.png", "--label", "Synthetic", "--license", "Generated here", "--providers", "orvlet-local-synthetic", "--allow-shared", "--allow-remix"]);
    await video(dir2, ["shot", "add", q, "--color", "#303030", "--seconds", "1", "--ref", "f1"]);
    assert.equal((await video(dir2, ["visibility", q, "shared"])).code, 0);
    const during = await video(dir2, ["render", q], async () => {
      assert.equal((await video(dir2, ["ref", "revoke", q, "f1"])).code, 0);
    });
    assert.equal(during.code, 2);
    assert.match(during.err, /consent-revoked-during-render/u);
    assert.match(during.err, /Stale output discarded/u);
    assert.deepEqual(await readdir(join(q, "renders")), []);
    const state = JSON.parse((await video(dir2, ["show", q, "--json"])).out);
    assert.equal(state.draftVisibility, "private");
    // Remix with consent granted records lineage.
    await video(dir2, ["ref", "add", q, "--file", "still.png", "--label", "Second", "--license", "Generated here", "--providers", "orvlet-local-synthetic", "--allow-remix"]);
    await video(dir2, ["shot", "add", q, "--color", "#404040", "--seconds", "0.4", "--ref", "f2"]);
    // Revision r3 still uses the revoked reference, so a remix from it is refused.
    const refused = await video(dir2, ["remix", q, "--to", join(dir2, "remix-old"), "--revision", "r3"]);
    assert.equal(refused.code, 2);
    assert.match(refused.err, /consent-remix/u);
    assert.equal(await exists(join(dir2, "remix-old")), false);
    // The head still uses it in shot s1: move that shot to the consented reference, then remix the head.
    assert.equal((await video(dir2, ["shot", "set", q, "s1", "--ref", "f2"])).code, 0);
    const head = JSON.parse((await video(dir2, ["show", q, "--json"])).out).head;
    const remix = await video(dir2, ["remix", q, "--to", join(dir2, "remix")]);
    assert.equal(remix.code, 0, remix.err);
    const remixed = JSON.parse(await readFile(join(dir2, "remix", "video-project.json"), "utf8"));
    assert.equal(remixed.remixOf.revisionId, head);
    assert.deepEqual(remixed.references.map((r: { id: string }) => r.id), ["f2"]);
    assert.notEqual(remixed.id, state.id);
  } finally {
    await rm(dir2, { recursive: true, force: true });
  }
});

test("CLI: retired, unknown and over-limit providers fail visibly without substitution", { timeout: 120_000 }, async () => {
  const dir = await workspace();
  const p = join(dir, "film");
  try {
    await video(dir, ["init", p, "--title", "Retired", "--fps", "25", "--size", "160x90", "--provider", "example-retired"]);
    await video(dir, ["shot", "add", p, "--color", "#101010", "--seconds", "1"]);
    const unknown = await video(dir, ["render", p]);
    assert.equal(unknown.code, 2);
    assert.match(unknown.err, /unknown-provider/u);
    await writeFile(
      join(dir, "registry.json"),
      JSON.stringify([{ id: "example-retired", label: "Example retired", status: "retired", notice: "the service was shut down", capabilities: { maxShots: 5, maxShotSeconds: 5, maxTotalSeconds: 5, audio: true, references: true, generative: true } }]),
    );
    const retired = await video(dir, ["render", p, "--registry", "registry.json"]);
    assert.equal(retired.code, 2);
    assert.match(retired.err, /provider-retired/u);
    assert.match(retired.err, /stays editable/u);
    assert.deepEqual(await readdir(p), ["video-project.json"]);
    // The saved project still opens and edits.
    assert.equal((await video(dir, ["shot", "add", p, "--color", "#202020", "--seconds", "1"])).code, 0);
    const shown = JSON.parse((await video(dir, ["show", p, "--json", "--registry", "registry.json"])).out);
    assert.equal(shown.provider.usable, false);
    assert.equal(shown.provider.code, "provider-retired");
    // Switching provider is only ever an explicit user action.
    const providers = JSON.parse((await video(dir, ["providers", "--json", "--registry", "registry.json"])).out);
    assert.deepEqual(providers.map((x: { id: string; status: string }) => [x.id, x.status]), [["orvlet-local-synthetic", "available"], ["example-retired", "retired"]]);
    assert.equal((await video(dir, ["provider", "set", p, "orvlet-local-synthetic"])).code, 0);
    assert.equal((await video(dir, ["render", p])).code, 0);
    // A shot beyond the provider's per-shot limit fails visibly and nothing is rendered.
    assert.equal((await video(dir, ["shot", "add", p, "--color", "#303030", "--seconds", "61"])).code, 0);
    const over = await video(dir, ["render", p]);
    assert.equal(over.code, 2);
    assert.match(over.err, /provider-limit/u);
    assert.match(over.err, /60 s per shot/u);
    assert.equal(await exists(join(p, "renders", "r6.mp4")), false);
    assert.equal((await video(dir, ["shot", "remove", p, "s3"])).code, 0);
    // Without ffmpeg the local provider is unavailable.
    const noTools = capture();
    const err = capture();
    const code = await runVideoCommand({ argv: ["render", p], stdout: noTools.stream, stderr: err.stream, env: { ...process.env, ORVLET_FFMPEG: "/nonexistent/ffmpeg" }, cwd: dir });
    assert.equal(code, 2);
    assert.match(err.text(), /provider-unavailable/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("video is a light command", () => {
  assert.equal(isLightCommandInvocation(["video", "providers"]), true);
});
