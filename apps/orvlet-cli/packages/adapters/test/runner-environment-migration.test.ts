import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { readRunnerEnvironments, runnerEnvironmentPaths, writeRunnerEnvironments } from "../src/environments/index.js";

const profile = { name: "build", host: "user@runner", directory: "~/project", env: { NODE_ENV: "test" } };
const serialized = ` { "environments": [${JSON.stringify(profile)}], "version": 1 }\n\n`;

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "orvlet-env-migration-"));
  const paths = runnerEnvironmentPaths({ HOME: home });
  await mkdir(dirname(paths.file), { recursive: true });
  return { home, paths, legacy: join(dirname(paths.file), "environments.json"), dispose: () => rm(home, { recursive: true, force: true }) };
}

test("SSH profiles have separate storage and legacy migration preserves every source byte", async () => {
  const f = await fixture();
  try {
    assert.equal(f.paths.file, join(f.home, ".orvlet", "cli", "runner-environments.json"));
    await writeFile(f.legacy, serialized);
    assert.deepEqual(await readRunnerEnvironments(f.paths.file), [profile]);
    assert.equal(await readFile(f.paths.file, "utf8"), serialized);
    assert.equal(await readFile(f.legacy, "utf8"), serialized);
    assert.equal((await stat(f.paths.file)).mode & 0o777, 0o600);
    await writeRunnerEnvironments(f.paths.file, []);
    assert.deepEqual(await readRunnerEnvironments(f.paths.file), []);
    assert.equal(await readFile(f.legacy, "utf8"), serialized, "later writes never change the legacy copy");
  } finally { await f.dispose(); }
});

test("headless object profiles coexist with a new SSH profile file", async () => {
  const f = await fixture();
  try {
    const headless = '{"version":1,"environments":{"build":{"setup":"npm ci"}}}\n';
    await writeFile(f.legacy, headless);
    assert.deepEqual(await readRunnerEnvironments(f.paths.file), []);
    await assert.rejects(stat(f.paths.file), { code: "ENOENT" });
    await writeRunnerEnvironments(f.paths.file, [profile]);
    assert.deepEqual(await readRunnerEnvironments(f.paths.file), [profile]);
    assert.equal(await readFile(f.legacy, "utf8"), headless);
  } finally { await f.dispose(); }
});

test("malformed legacy JSON and invalid SSH profiles remain untouched and produce errors", async () => {
  for (const text of ['{invalid', '{"version":1,"environments":[{"name":"missing-host"}]}', JSON.stringify({ version: 1, environments: [profile, profile] })]) {
    const f = await fixture();
    try {
      await writeFile(f.legacy, text);
      await assert.rejects(readRunnerEnvironments(f.paths.file), (error: Error) => error.message.includes(f.legacy));
      assert.equal(await readFile(f.legacy, "utf8"), text);
      await assert.rejects(stat(f.paths.file), { code: "ENOENT" });
    } finally { await f.dispose(); }
  }
});

test("an existing new file is authoritative even when malformed", async () => {
  const f = await fixture();
  try {
    await writeFile(f.legacy, serialized);
    await writeRunnerEnvironments(f.paths.file, []);
    assert.deepEqual(await readRunnerEnvironments(f.paths.file), []);
    await writeFile(f.paths.file, '{broken');
    await assert.rejects(readRunnerEnvironments(f.paths.file), (error: Error) => error.message.includes(f.paths.file));
    assert.equal(await readFile(f.paths.file, "utf8"), '{broken');
    assert.equal(await readFile(f.legacy, "utf8"), serialized);
  } finally { await f.dispose(); }
});

test("concurrent migrations publish one complete file and clean their temporary files", async () => {
  const f = await fixture();
  try {
    await writeFile(f.legacy, serialized);
    const results = await Promise.all(Array.from({ length: 12 }, () => readRunnerEnvironments(f.paths.file)));
    assert.ok(results.every((result) => JSON.stringify(result) === JSON.stringify([profile])));
    assert.equal(await readFile(f.paths.file, "utf8"), serialized);
    assert.equal(await readFile(f.legacy, "utf8"), serialized);
    assert.deepEqual((await readdir(dirname(f.paths.file))).sort(), ["environments.json", "runner-environments.json"]);
  } finally { await f.dispose(); }
});

test("missing files yield no profiles and unrelated custom paths do not trigger migration", async () => {
  const f = await fixture();
  try {
    assert.deepEqual(await readRunnerEnvironments(f.paths.file), []);
    await writeFile(f.legacy, serialized);
    assert.deepEqual(await readRunnerEnvironments(join(dirname(f.paths.file), "custom.json")), []);
    await assert.rejects(stat(f.paths.file), { code: "ENOENT" });
  } finally { await f.dispose(); }
});
