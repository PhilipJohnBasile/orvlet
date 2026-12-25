// Format after edits (specs/auto-format.md): the Host-side settings file access.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { autoFormatProjectKey, parseAutoFormatSettingsText } from "@orvlet/shared/auto-format";
import { createAutoFormatSettingsAccess } from "../src/system/autoFormatSettings.js";

test("reads off by default, writes per project key atomically with private mode", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-auto-format-host-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const settingsPath = join(dir, "cli", "auto-format.json");
  const access = createAutoFormatSettingsAccess({ settingsPath });

  assert.deepEqual(await access.get({ workspacePath: "/work/app/" }), {
    filePath: settingsPath,
    key: "/work/app",
    enabled: false,
    securityGuidance: false,
    gitCheckpoints: true,
    gitCheckpointsAllProjects: true,
  });
  const on = await access.set({ workspacePath: "/work/app", enabled: true });
  assert.equal(on.enabled, true);
  await access.set({ workspacePath: "/elsewhere", workspaceIdentity: "ssh://host/repo", enabled: true });
  const parsed = parseAutoFormatSettingsText(await readFile(settingsPath, "utf8"));
  assert.ok(parsed.ok);
  assert.deepEqual(Object.keys(parsed.ok ? parsed.file.projects : {}).sort(), ["/work/app", "ssh://host/repo"]);
  assert.equal((await stat(settingsPath)).mode & 0o777, 0o600);
  assert.equal((await access.get({ workspacePath: "/elsewhere" })).enabled, false, "a path is not the identity");

  const off = await access.set({ workspacePath: "/work/app", enabled: false });
  assert.equal(off.enabled, false);
  assert.equal(autoFormatProjectKey({ workspacePath: "/p", workspaceIdentity: "  id " }), "id");
});

test("an invalid file is reported and never overwritten", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-auto-format-host-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const settingsPath = join(dir, "auto-format.json");
  await writeFile(settingsPath, "{ broken");
  const access = createAutoFormatSettingsAccess({ settingsPath });
  const view = await access.get({ workspacePath: "/work/app" });
  assert.equal(view.enabled, false);
  assert.match(view.error ?? "", /not valid JSON/u);
  await assert.rejects(access.set({ workspacePath: "/work/app", enabled: true }), /Fix or remove/u);
  assert.equal(await readFile(settingsPath, "utf8"), "{ broken");
});

test("security guidance after edits is a second per-project flag that keeps format-after-edits", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-auto-format-host-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const settingsPath = join(dir, "cli", "auto-format.json");
  const access = createAutoFormatSettingsAccess({ settingsPath });

  const guided = await access.set({ workspacePath: "/work/app", securityGuidance: true });
  assert.deepEqual([guided.enabled, guided.securityGuidance], [false, true], "turning guidance on leaves formatting off");
  const both = await access.set({ workspacePath: "/work/app", enabled: true });
  assert.deepEqual([both.enabled, both.securityGuidance], [true, true], "an omitted flag keeps its value");
  const raw = JSON.parse(await readFile(settingsPath, "utf8"));
  assert.deepEqual(raw.projects["/work/app"], { enabled: true, securityGuidance: true });
  assert.equal((await access.get({ workspacePath: "/elsewhere" })).securityGuidance, false, "per project");
  assert.equal((await access.get({ workspacePath: "/p", workspaceIdentity: "ssh://h/r" })).securityGuidance, false, "a path is not the identity");

  const formatOff = await access.set({ workspacePath: "/work/app", enabled: false });
  assert.deepEqual([formatOff.enabled, formatOff.securityGuidance], [false, true]);
  const none = await access.set({ workspacePath: "/work/app", securityGuidance: false });
  assert.deepEqual([none.enabled, none.securityGuidance], [false, false]);
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")).projects, {}, "a project with no flag on is removed");
  await assert.rejects(access.set({ workspacePath: "/work/app" }), /at least one setting/u);
  // A file written before this flag existed still reads.
  await writeFile(settingsPath, JSON.stringify({ version: 1, projects: { "/old": { enabled: true } } }));
  const old = await access.get({ workspacePath: "/old" });
  assert.deepEqual([old.enabled, old.securityGuidance, old.error], [true, false, undefined]);
});

test("Git step checkpoints: on by default, off per project or for every project, off while the file is damaged", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-auto-format-host-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const settingsPath = join(dir, "cli", "auto-format.json");
  const access = createAutoFormatSettingsAccess({ settingsPath });
  const view = async (target: { workspacePath: string; workspaceIdentity?: string }) => {
    const got = await access.get(target);
    return [got.gitCheckpoints, got.gitCheckpointsAllProjects];
  };

  assert.deepEqual(await view({ workspacePath: "/work/app" }), [true, true]);
  const off = await access.set({ workspacePath: "/work/app", workspaceIdentity: "ssh://h/r", gitCheckpoints: false });
  assert.deepEqual([off.gitCheckpoints, off.gitCheckpointsAllProjects], [false, true]);
  assert.deepEqual(await view({ workspacePath: "/work/app" }), [true, true], "the identity, not the path, is the key");
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")).projects, { "ssh://h/r": { gitCheckpointsOff: true } });

  // Every project: no project key needed; the per-project opt-out stays when it is turned back on.
  const allOff = await access.set({ gitCheckpointsAllProjects: false });
  assert.deepEqual([allOff.key, allOff.gitCheckpoints, allOff.gitCheckpointsAllProjects], [null, false, false]);
  assert.deepEqual(await view({ workspacePath: "/elsewhere" }), [false, false]);
  await access.set({ gitCheckpointsAllProjects: true });
  assert.deepEqual(await view({ workspacePath: "/elsewhere" }), [true, true]);
  assert.deepEqual(await view({ workspacePath: "/x", workspaceIdentity: "ssh://h/r" }), [false, true]);
  await assert.rejects(access.set({ gitCheckpoints: false }), /project path or identity/u);

  // Other flags of the same project are kept.
  await access.set({ workspacePath: "/x", workspaceIdentity: "ssh://h/r", enabled: true });
  await access.set({ workspacePath: "/x", workspaceIdentity: "ssh://h/r", gitCheckpoints: true });
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")).projects, { "ssh://h/r": { enabled: true } });

  await writeFile(settingsPath, "{ broken");
  assert.deepEqual(await view({ workspacePath: "/work/app" }), [false, false], "a damaged file never loses an opt-out");
});
