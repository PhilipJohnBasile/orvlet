// Run with: pnpm exec tsx --test tests/install-update-row2096.test.ts
// specs/manual-in-app-updates.md ("Install and restart journey", row 2096): the install journey against real
// disk images (hdiutil) and real files in a temporary directory; only the restart is recorded, not performed.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { removeSupersededApp, runInstall, type InstallPorts } from "../packages/desktop/src/main/updates/installUpdate.ts";
import { createInstallResultStore } from "../packages/desktop/src/main/updates/installJourney.ts";
import type { InstallJourney } from "../packages/shared/src/update-install.ts";

const exec = promisify(execFile);
const realRun: InstallPorts["run"] = async (file, args) =>
  exec(file, args).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    (error: { code?: number; stdout?: string; stderr?: string }) => ({ code: typeof error.code === "number" ? error.code : 1, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }),
  );

async function makeImage(root: string, name: string, files: Record<string, string>): Promise<string> {
  const source = join(root, `src-${name}`);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(source, path, ".."), { recursive: true });
    await writeFile(join(source, path), content);
  }
  const image = join(root, `${name}.dmg`);
  const made = await realRun("/usr/bin/hdiutil", ["create", "-quiet", "-srcfolder", source, "-format", "UDZO", "-volname", name, image]);
  assert.equal(made.code, 0, made.stderr);
  return image;
}

async function scenario(run: (ctx: { root: string; target: string; ports: InstallPorts; relaunched: string[]; journeys: InstallJourney[]; store: ReturnType<typeof createInstallResultStore>; work: string }) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-install-"));
  try {
    const target = join(root, "apps", "Orvlet.app");
    await mkdir(join(target, "Contents"), { recursive: true });
    await writeFile(join(target, "Contents", "marker.txt"), "old");
    const relaunched: string[] = [];
    const ports: InstallPorts = { run: realRun, relaunch: async (app) => void relaunched.push(app), now: () => new Date("2026-10-26T12:00:00Z") };
    await run({ root, target, ports, relaunched, journeys: [], store: createInstallResultStore(join(root, "state", "install-result.json")), work: join(root, "work") });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const mounts = async () => (await realRun("/sbin/mount", [])).stdout;

test("a good image replaces the app, stores success once, detaches the image and arranges the restart", { timeout: 120_000 }, async () => {
  await scenario(async ({ root, target, ports, relaunched, store, work }) => {
    const image = await makeImage(root, "good", { "Orvlet.app/Contents/marker.txt": "new", "Orvlet.app/Contents/Info.plist": "<plist/>" });
    const journeys: InstallJourney[] = [];
    const result = await runInstall({ imagePath: image, targetApp: target, workDirectory: work, fromVersion: "1.0.0", toVersion: "2.0.0", ports, store, publish: (journey) => journeys.push(journey) });
    assert.equal(result.status, "success");
    assert.equal(await readFile(join(target, "Contents", "marker.txt"), "utf8"), "new");
    assert.deepEqual((await readdir(join(root, "apps"))).sort(), ["Orvlet.app", "Orvlet.app.orvlet-old"], "the old app is set aside, not deleted under a running process");
    await removeSupersededApp(target);
    assert.deepEqual(await readdir(join(root, "apps")), ["Orvlet.app"], "the new process removes it at its next start");
    assert.deepEqual(relaunched, [target]);
    assert.ok(!(await mounts()).includes(join(work, "volume")), "the image is detached");
    // The journey was published step by step, not dismissable while running.
    assert.ok(journeys.length >= 8);
    assert.equal(journeys[0]!.dismissable, false);
    assert.deepEqual(journeys.at(-1)!.steps, { verify: "done", prepare: "done", replace: "done", relaunch: "done" });
    // The relaunched process reports success once.
    const relaunchedStore = createInstallResultStore(join(root, "state", "install-result.json"));
    assert.deepEqual(await relaunchedStore.consume(), { status: "success", fromVersion: "1.0.0", toVersion: "2.0.0", finishedAt: "2026-10-26T12:00:00.000Z" });
    assert.equal(await relaunchedStore.consume(), null);
  });
});

test("an image without an app fails at prepare with the cause, keeps the installed app and detaches", { timeout: 120_000 }, async () => {
  await scenario(async ({ root, target, ports, relaunched, store, work }) => {
    const image = await makeImage(root, "empty", { "README.txt": "no app here" });
    const journeys: InstallJourney[] = [];
    const result = await runInstall({ imagePath: image, targetApp: target, workDirectory: work, fromVersion: "1.0.0", toVersion: "2.0.0", ports, store, publish: (journey) => journeys.push(journey) });
    assert.equal(result.status, "failed");
    assert.equal(result.status === "failed" && result.step, "prepare");
    assert.match(result.status === "failed" ? result.cause : "", /does not contain an app/u);
    assert.equal(await readFile(join(target, "Contents", "marker.txt"), "utf8"), "old");
    assert.deepEqual(relaunched, []);
    assert.equal(journeys.at(-1)!.dismissable, true, "dismissable after a failure");
    assert.equal(journeys.at(-1)!.steps.prepare, "failed");
    assert.ok(!(await mounts()).includes(join(work, "volume")));
    assert.equal(await store.consume(), null, "a live failure is shown in the installer, not stored for the next start");
  });
});

test("an unwritable install folder fails at replace and leaves the installed app untouched", { timeout: 120_000 }, async () => {
  await scenario(async ({ root, target, ports, relaunched, store, work }) => {
    const image = await makeImage(root, "good2", { "Orvlet.app/Contents/marker.txt": "new" });
    await chmod(join(root, "apps"), 0o555);
    try {
      const result = await runInstall({ imagePath: image, targetApp: target, workDirectory: work, fromVersion: "1.0.0", toVersion: "2.0.0", ports, store, publish: () => undefined });
      assert.equal(result.status, "failed");
      assert.equal(result.status === "failed" && result.step, "replace");
      assert.match(result.status === "failed" ? result.cause : "", /cannot write to/u);
    } finally {
      await chmod(join(root, "apps"), 0o755);
    }
    assert.equal(await readFile(join(target, "Contents", "marker.txt"), "utf8"), "old");
    assert.deepEqual(relaunched, []);
  });
});

test("a failed restart stores the failure, with its cause, for the next start", { timeout: 120_000 }, async () => {
  await scenario(async ({ root, target, ports, store, work }) => {
    const image = await makeImage(root, "good3", { "Orvlet.app/Contents/marker.txt": "new" });
    const failing: InstallPorts = { ...ports, relaunch: async () => { throw new Error("could not start the new app"); } };
    const result = await runInstall({ imagePath: image, targetApp: target, workDirectory: work, fromVersion: "1.0.0", toVersion: "2.0.0", ports: failing, store, publish: () => undefined });
    assert.equal(result.status === "failed" && result.step, "relaunch");
    const stored = await createInstallResultStore(join(root, "state", "install-result.json")).consume();
    assert.equal(stored?.status, "failed");
    assert.match(stored?.status === "failed" ? stored.cause : "", /could not start the new app/u);
  });
});

test("a missing download fails at verify", async () => {
  await scenario(async ({ root, target, ports, store, work }) => {
    const result = await runInstall({ imagePath: join(root, "nope.dmg"), targetApp: target, workDirectory: work, fromVersion: "1.0.0", toVersion: "2.0.0", ports, store, publish: () => undefined });
    assert.equal(result.status === "failed" && result.step, "verify");
    await assert.rejects(stat(join(root, "apps", "Orvlet.app.orvlet-new")));
  });
});
