// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/sound-tool-route.row1567.test.ts
// specs/sound-timeline.md, "Media tool routes": `orvlet sound generate --route runner:<id>` and
// `--route local:tool:<id>` run the example media tool (scripts/media-tools/orvlet_media_tool.py,
// procedural synthesis plus a CC0 library) on a runner or on this Mac, keep the asset with its
// provenance, place it on the timeline with loop and fades, export and verify. The runner is a
// stand-in whose `ssh` runs commands with this machine's sh (the container test uses real SSH).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runSoundCommand } from "../src/sound-command.ts";

const TOOL = fileURLToPath(new URL("../../../../../scripts/media-tools/orvlet_media_tool.py", import.meta.url));
let python: string | undefined;
try {
  python = execFileSync("/bin/sh", ["-c", "command -v python3"], { encoding: "utf8" }).trim() || undefined;
} catch {
  python = undefined;
}
const skip = python ? false : "python3 is not installed";

function capture() {
  let value = "";
  const stream = new Writable({ write(chunk, _e, callback) { value += chunk.toString(); callback(); } });
  return { stream, text: () => value };
}

async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sound-tool-")));
  const home = join(root, "home");
  const runnerDir = join(root, "runner");
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await mkdir(join(home, ".orvlet", "media-routes", "v1"), { recursive: true });
  await mkdir(runnerDir, { recursive: true });
  const ssh = join(root, "fake-ssh");
  await writeFile(ssh, '#!/bin/sh\nwhile [ $# -gt 0 ]; do if [ "$1" = "--" ]; then shift; shift; break; fi; shift; done\nexec sh -c "$1"\n');
  await chmod(ssh, 0o755);
  await writeFile(join(home, ".orvlet", "cli", "runner-environments.json"), JSON.stringify({ version: 1, environments: [{ name: "sound-box", host: "runner@sound.example", directory: runnerDir }] }));
  const identity = `ssh://runner@sound.example${runnerDir}`;
  // A one-sample CC0 library: a short click, tagged "rain" and "drop".
  const library = join(root, "library");
  await mkdir(library);
  const rate = 48_000;
  const samples = Array.from({ length: 2_400 }, (_, i) => Math.round(Math.sin((2 * Math.PI * 1_500 * i) / rate) * Math.exp(-i / 300) * 12_000));
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((value, index) => data.writeInt16LE(value, index * 2));
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + data.length, 4); header.write("WAVE", 8); header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write("data", 36); header.writeUInt32LE(data.length, 40);
  const wav = Buffer.concat([header, data]);
  await writeFile(join(library, "drop.wav"), wav);
  const { createHash } = await import("node:crypto");
  await writeFile(join(library, "library.json"), JSON.stringify({ samples: [{ id: "test-drop", file: "drop.wav", tags: ["rain", "drop"], license: "CC0-1.0", source: "generated for this test", author: "Orvlet tests", sha256: createHash("sha256").update(wav).digest("hex"), gainDb: -9 }] }));
  const command = [python!, "-I", TOOL, "sound", "--library", library];
  await writeFile(join(home, ".orvlet", "media-routes", "v1", "routes.json"), JSON.stringify({
    schema: 1,
    routes: [
      { id: "sound-box", label: "Procedural sound", on: "runner", environment: "sound-box", expectedIdentity: identity, command, model: "orvlet procedural sound", license: "Apache-2.0", modalities: { audio: { maxCount: 1, maxDurationSeconds: 30 } } },
      { id: "sound-mac", label: "Procedural sound", on: "local", command, model: "orvlet procedural sound", license: "Apache-2.0", modalities: { audio: { maxCount: 1, maxDurationSeconds: 30 } } },
      { id: "slow-box", label: "Slow", on: "runner", environment: "sound-box", expectedIdentity: identity, command: ["/bin/sh", "-c", "sleep 60", "sh"], model: "none", license: "Apache-2.0", modalities: { audio: { maxCount: 1, maxDurationSeconds: 30 } } },
    ],
  }));
  const env = { ...process.env, HOME: home } as Record<string, string>;
  // runner tool jobs read HOME for the environments file and run this ssh program.
  env.PATH = `${root}/bin:${process.env.PATH ?? ""}`;
  await mkdir(join(root, "bin"));
  await writeFile(join(root, "bin", "ssh"), await readFile(ssh));
  await chmod(join(root, "bin", "ssh"), 0o755);
  const sound = async (argv: string[], extra: { signal?: AbortSignal } = {}) => {
    const out = capture();
    const err = capture();
    const code = await runSoundCommand({ argv, stdout: out.stream, stderr: err.stream, cwd: root, env, now: () => new Date("2026-10-18T12:00:00.000Z"), ...extra });
    return { code, out: out.text(), err: err.text() };
  };
  return { root, runnerDir, identity, sound };
}

test("a runner sound route makes a loopable ambience with CC0 provenance that is placed, exported and verified", { skip }, async () => {
  const { root, runnerDir, identity, sound } = await setup();
  try {
    assert.equal((await sound(["new", "p", "--name", "Runner scene"])).code, 0);
    const refused = await sound(["generate", "p", "--route", "runner:sound-box", "--prompt", "steady rain on a tin roof", "--duration", "3", "--loop", "--id", "rain"]).catch((error: Error) => ({ code: -1, out: "", err: error.message }));
    assert.notEqual(refused.code, 0);
    assert.match(refused.err + refused.out, /--accept-upload/);
    assert.deepEqual(JSON.parse(await readFile(join(root, "p", "sound-project.json"), "utf8")).jobs, [], "a refusal writes no job");
    const rain = await sound(["generate", "p", "--route", "runner:sound-box", "--prompt", "steady rain on a tin roof", "--duration", "3", "--loop", "--seed", "4", "--id", "rain", "--accept-upload"]);
    assert.equal(rain.code, 0, rain.err);
    assert.match(rain.out, new RegExp(`on ${identity.replace(/[/.]/gu, "\\$&")}`));
    const local = await sound(["generate", "p", "--route", "local:tool:sound-mac", "--prompt", "a heavy door slam", "--duration", "1", "--id", "slam"]);
    assert.equal(local.code, 0, local.err);
    const project = JSON.parse(await readFile(join(root, "p", "sound-project.json"), "utf8"));
    const asset = project.assets.find((entry: { id: string }) => entry.id === "rain");
    assert.equal(asset.loopable, true);
    assert.ok(asset.loop.seamDeltaRatio <= 3);
    assert.equal(asset.provenance.runnerIdentity, identity);
    assert.equal(asset.provenance.samples[0].license, "CC0-1.0");
    assert.equal(asset.source.settings.toolKind, "rain");
    assert.equal(project.jobs.find((job: { route: string }) => job.route === "runner:sound-box").billing.estimatedCostUsd, 0);
    assert.equal(project.assets.find((entry: { id: string }) => entry.id === "slam").provenance.runnerIdentity, undefined, "the local route stays on this Mac");
    assert.equal((await readdir(join(runnerDir, ".orvlet", "media-jobs"))).length, 1, "only the runner route used the runner");
    assert.equal((await sound(["place", "p", "--asset", "rain", "--track", "ambience", "--at", "0", "--duration", "6", "--loop", "--fade-in", "0.5", "--fade-out", "1", "--id", "bed"])).code, 0);
    assert.equal((await sound(["place", "p", "--asset", "slam", "--track", "fx", "--at", "2", "--fade-out", "0.1", "--id", "hit"])).code, 0);
    const exported = await sound(["export", "p", "--out", "out/scene.wav"]);
    assert.equal(exported.code, 0, exported.err);
    const verified = await sound(["verify", "p", "--export", "out/scene.wav"]);
    assert.equal(verified.code, 0, verified.err);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an interrupted runner sound job is cancelled on the runner and leaves no asset", { skip }, async () => {
  const { root, runnerDir, sound } = await setup();
  try {
    assert.equal((await sound(["new", "p", "--name", "Cancel"])).code, 0);
    const controller = new AbortController();
    const pending = sound(["generate", "p", "--route", "runner:slow-box", "--prompt", "wind", "--duration", "2", "--accept-upload"], { signal: controller.signal });
    const base = join(runnerDir, ".orvlet", "media-jobs");
    let pid = 0;
    for (let i = 0; i < 200 && !pid; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const ids = await readdir(base).catch(() => []);
      if (ids[0] && (await readdir(join(base, ids[0]))).includes("pid")) pid = Number(await readFile(join(base, ids[0], "pid"), "utf8"));
    }
    assert.ok(pid > 0);
    controller.abort();
    const result = await pending;
    assert.equal(result.code, 130, result.err);
    assert.throws(() => process.kill(pid, 0), "the runner's process is gone");
    const project = JSON.parse(await readFile(join(root, "p", "sound-project.json"), "utf8"));
    assert.equal(project.assets.length, 0);
    assert.equal(project.jobs[0].state, "canceled");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
