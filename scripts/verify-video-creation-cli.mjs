#!/usr/bin/env node
// Real built-CLI acceptance for specs/video-creation.md (ledger row 1518).
// Usage: node scripts/verify-video-creation-cli.mjs [path/to/orvlet.cjs]
// Runs the built `orvlet video` through a synthetic scene: shot timing and audio sync through
// revisions, restore, render, export and verify; consent revocation; a retired provider.
// Uses a temporary directory and the user's ffmpeg; no network, no model, no live capture.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cli = resolve(process.argv[2] ?? "apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
assert.ok(existsSync(cli), `Built CLI not found at ${cli}; build it first.`);
const dir = mkdtempSync(join(tmpdir(), "orvlet-video-cli-"));
const home = join(dir, "home");
const log = [];

function video(...args) {
  const result = spawnSync(process.execPath, [cli, "video", ...args], {
    cwd: dir,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, HOME: home, ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1" },
  });
  log.push({ args, status: result.status, stdout: result.stdout.trim().split("\n").slice(-3).join(" | "), stderr: result.stderr.trim().split("\n").slice(-2).join(" | ") });
  return result;
}
const ok = (...args) => {
  const r = video(...args);
  assert.equal(r.status, 0, `${args.join(" ")} failed: ${r.stderr}${r.stdout}`);
  return r;
};
const refused = (pattern, ...args) => {
  const r = video(...args);
  assert.equal(r.status, 2, `${args.join(" ")} should fail (status ${r.status}): ${r.stdout}`);
  assert.match(r.stderr, pattern);
  return r;
};

try {
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=magenta:s=64x64", "-frames:v", "1", join(dir, "still.png")]);
  const p = join(dir, "film");
  ok("init", p, "--title", "Synthetic scene", "--fps", "25", "--size", "160x90");
  ok("shot", "add", p, "--color", "#ff0000", "--seconds", "1", "--prompt", "red opening");
  ok("shot", "add", p, "--color", "#00c800", "--seconds", "0.8", "--prompt", "green middle");
  ok("shot", "add", p, "--color", "#0000ff", "--seconds", "1.2", "--prompt", "blue end");
  ok("cue", "add", p, "--shot", "s2", "--at", "0.2", "--seconds", "0.4", "--hz", "880");
  ok("cue", "add", p, "--shot", "s3", "--at", "0", "--seconds", "0.2", "--hz", "440");
  refused(/not-whole-frames/u, "shot", "set", p, "s1", "--seconds", "0.03");
  ok("shot", "set", p, "s1", "--seconds", "2");
  ok("restore", p, "r6");
  ok("render", p);
  const report = JSON.parse(ok("verify", p, "--json").stdout);
  assert.equal(report.ok, true);
  assert.equal(report.frames, 75);
  const target = join(dir, "export", "scene.mp4");
  ok("export", p, "--out", target);
  assert.deepEqual(readdirSync(join(dir, "export")), ["scene.mp4"]);
  ok("verify", target, "--dir", p);

  // Consent and revocation.
  const q = join(dir, "consent");
  ok("init", q, "--title", "Consent", "--fps", "25", "--size", "160x90");
  ok("ref", "add", q, "--file", join(dir, "still.png"), "--label", "Synthetic square", "--license", "Generated for this check", "--providers", "orvlet-local-synthetic");
  ok("shot", "add", q, "--color", "#202020", "--seconds", "1", "--ref", "f1");
  ok("render", q);
  ok("verify", q);
  ok("ref", "revoke", q, "f1");
  refused(/revoked/u, "export", q, "--out", join(dir, "denied.mp4"));
  assert.equal(existsSync(join(dir, "denied.mp4")), false);
  refused(/consent-revoked/u, "render", q);

  // Retired provider: opens, stays editable, fails visibly, nothing substituted.
  const r = join(dir, "retired");
  ok("init", r, "--title", "Retired", "--fps", "25", "--size", "160x90", "--provider", "example-retired");
  ok("shot", "add", r, "--color", "#101010", "--seconds", "1");
  writeFileSync(
    join(dir, "registry.json"),
    JSON.stringify([{ id: "example-retired", label: "Example retired", status: "retired", notice: "the service was shut down", capabilities: { maxShots: 5, maxShotSeconds: 5, maxTotalSeconds: 5, audio: true, references: true, generative: true } }]),
  );
  refused(/provider-retired/u, "render", r, "--registry", join(dir, "registry.json"));
  refused(/unknown-provider/u, "render", r);
  assert.deepEqual(readdirSync(r), ["video-project.json"]);
  ok("shot", "add", r, "--color", "#202020", "--seconds", "1");
  console.log(JSON.stringify({ ok: true, cli, steps: log.length, log }, null, 2));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
