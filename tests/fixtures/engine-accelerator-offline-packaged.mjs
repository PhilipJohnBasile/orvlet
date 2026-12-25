// Signed Electron control-path qualification using only disposable inert local files.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { MANAGED_ENGINE_RECIPES } from "../../packages/shared/src/managed-engine-installs.ts";
import { managedEngineExecutable } from "../../packages/desktop/src/main/managedEngines/managedEngineInstaller.ts";
import { sealOmlxTree } from "../../packages/desktop/src/main/managedEngines/managedOmlxTree.ts";
import { sealComfyTree } from "../../packages/desktop/src/main/managedEngines/managedComfyTree.ts";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const [appBundle = "/Applications/Orvlet.app", directory] = process.argv.slice(2);
assert.ok(directory, "Supply a new evidence directory as the second argument.");
const packagePath = await realpath(appBundle);
assert.equal(packagePath, resolve(appBundle), "Supply a canonical signed .app path.");
const verify = promisify(execFile);
await verify("/usr/bin/codesign", ["--verify", "--deep", "--strict", packagePath]);
const signature = await verify("/usr/bin/codesign", ["-dv", "--verbose=4", packagePath]);
assert.match(signature.stderr, /^Authority=/mu, "A signed release certificate is required.");
const out = resolve(directory);
await mkdir(out, { mode: 0o700 });
const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-engine-offline-")));
const data = join(home, ".orvlet");
const workspace = join(home, "project");
const executableName = (await verify("/usr/libexec/PlistBuddy", [
  "-c", "Print :CFBundleExecutable", join(packagePath, "Contents/Info.plist"),
])).stdout.trim();
assert.match(executableName, /^[a-z0-9_.-]+$/iu);
const executable = join(packagePath, "Contents/MacOS", executableName);
async function hash(file) {
  const digest = createHash("sha256");
  for await (const bytes of createReadStream(file)) digest.update(bytes);
  return digest.digest("hex");
}
const packageInputs = async () => ({
  executableSHA256: await hash(executable),
  asarSHA256: await hash(join(packagePath, "Contents/Resources/app.asar")),
});
const report = {
  scope: "Signed packaged Electron, Work offline, inert preseeded records. No upstream acquisition, engine process launch, model inference, performance or volume detach.",
  packagePath, signature: signature.stderr.trim(), inputs: await packageInputs(), checks: [], failures: [], passed: false,
};
const save = () => writeFile(join(out, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
let app;
try {
  await mkdir(workspace);
  await mkdir(join(data, "v2"), { recursive: true });
  await writeFile(join(data, "v2/setting.json"), JSON.stringify({
    offlineMode: true, networkAuditLog: true, chromiumHardwareAcceleration: false,
    computerUseEnabled: false, browserUseChromeEnabled: false, companionPetEnabled: false,
    voiceInputEnabled: false, settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: workspace, workspacePurpose: "project" }],
    recentProjects: [workspace],
  }));
  const modelPath = join(home, "preserved.gguf");
  const externalPath = join(home, "external-install", "settings");
  await mkdir(dirname(externalPath));
  await writeFile(modelPath, "inert model sentinel");
  await writeFile(externalPath, "external install sentinel");
  const before = [await hash(modelPath), await hash(externalPath)];
  const matrix = [];
  for (const recipe of MANAGED_ENGINE_RECIPES) {
    const isLlmster = recipe.engine === "lmstudio-llmster";
    const revisions = isLlmster ? ["fixture-1", "fixture-2"].map((tag) => {
      const sha512 = createHash("sha512").update(tag).digest("hex");
      return { tag, commit: `sha512-${sha512}`, artifact: { url: `https://fixture.invalid/${tag}`, sha512 } };
    }) : recipe.revisions.slice(0, 2);
    assert.equal(revisions.length, 2, `Add fixture identities for ${recipe.engine}`);
    const enginePath = join(data, "engines", recipe.engine);
    const builds = [];
    for (const revision of revisions) {
      const installPath = join(enginePath, revision.commit);
      const executablePath = managedEngineExecutable(recipe, installPath);
      await mkdir(dirname(executablePath), { recursive: true });
      await writeFile(executablePath, `inert fixture bytes for ${recipe.engine}/${revision.tag}`);
      await writeFile(join(installPath, "LICENSE"), "fixture license");
      if (recipe.engine === "comfyui") {
        await mkdir(join(installPath, "src"), { recursive: true });
        await writeFile(join(installPath, "src", "LICENSE"), "fixture license");
      }
      const treeSha256 = recipe.engine === "comfyui" ? await sealComfyTree(installPath, revision.commit) :
        ["llama.cpp", "ollama"].includes(recipe.engine) ? undefined : await sealOmlxTree(installPath);
      const llmsterHome = isLlmster ? join(enginePath, "data", randomUUID(), "home") : undefined;
      if (llmsterHome) await mkdir(llmsterHome, { recursive: true });
      builds.push({
        revision: revision.commit, tag: revision.tag, recipeVersion: recipe.recipeVersion,
        installPath, executablePath, sourceUrl: recipe.sourceUrl, builtAt: new Date(0).toISOString(),
        executableSha256: await hash(executablePath), buildDevices: ["Metal"],
        ...(treeSha256 ? { treeSha256 } : {}), ...(revision.artifact ? { artifact: revision.artifact } : {}),
        ...(llmsterHome ? { llmsterHome, daemonVersion: revision.tag } : {}),
      });
    }
    const recordPath = join(enginePath, "install.json");
    await writeFile(recordPath, JSON.stringify({ version: 1, engine: recipe.engine, current: builds[1], previous: builds[0],
      ...(recipe.needsModel ? { modelPath } : {}), updatedAt: new Date(0).toISOString() }));
    const unclaimed = join(enginePath, "user-settings");
    await writeFile(unclaimed, "retained settings");
    matrix.push({ id: recipe.engine, builds, recordPath, unclaimed });
  }

  const { page } = await launchDesktop({ home, workspace, env: {
    HOME: home, USERPROFILE: home, ORVLET_DATA_BASE_DIR: home, ORVLET_STORAGE_DIR: data,
    ORVLET_SESSION_DB_PATH: join(data, "session.db"),
    ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: join(data, "personal-providers.json"),
    ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1", ORVLET_DISABLE_FOUNDATION_MODELS_BRIDGE: "1",
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  } }, "Engine lifecycle qualification", {
    packagedExecutable: { path: executable, sha256: report.inputs.executableSHA256 },
    packagedArgs: ["--use-mock-keychain"], chromiumSoftwareRenderer: true, backgroundAcceptance: true,
    onApp: value => { app = value; },
  });
  report.mainPid = await app.evaluate(() => process.pid);
  page.on("pageerror", (error) => report.failures.push(error.message));
  await page.getByRole("button", { name: "Don't trust", exact: true }).click({ timeout: 3_000 }).catch(() => {});
  await page.getByTestId("sidebar-destination-models").click();

  for (const { id, builds, recordPath, unclaimed } of matrix) {
    const record = async () => JSON.parse(await readFile(recordPath, "utf8"));
    const checkHealth = page.getByTestId(`managed-engine-health-${id}`);
    const health = page.getByTestId(`managed-engine-health-status-${id}`);
    await checkHealth.click();
    await waitFor(async () => /SHA-256 intact/u.test(await health.textContent().catch(() => "")), `${id} verified`);
    await page.getByTestId(`managed-engine-rollback-${id}`).click();
    await waitFor(async () => (await record()).current?.revision === builds[0].revision, `${id} rollback`);
    await page.evaluate(async ({ engine, revision }) => {
      const api = window.orvlet.managedEngines;
      const preview = await api.preview({ engine, revision });
      if (preview.kind !== "swap" || preview.blockers.length !== 0) {
        throw new Error(`Retained build did not pass offline preview: ${preview.blockers.join(", ")}`);
      }
      await api.install({ engine, revision });
    }, { engine: id, revision: builds[1].revision });
    await waitFor(async () => (await record()).current?.revision === builds[1].revision, `${id} retained update`);
    const remove = page.getByTestId(`managed-engine-remove-${id}`);
    await remove.click();
    await page.getByTestId("managed-engine-remove-confirm").click();
    await waitFor(async () => !(await record()).current, `${id} removal`);
    for (const build of builds) {
      await assert.rejects(readFile(build.executablePath), { code: "ENOENT" });
      if (build.llmsterHome) assert.equal(await realpath(build.llmsterHome), build.llmsterHome);
    }
    assert.equal(await readFile(unclaimed, "utf8"), "retained settings");
    report.checks.push({ engine: id, verified: true, rollback: true, offlineRetainedUpdate: true, removed: true, sourceInstall: "unrun" });
    await save();
  }

  const offlineRefusal = await page.evaluate(async () => {
    try {
      await window.orvlet.managedEngines.resolveLatest({ engine: "lmstudio-llmster" });
      return null;
    } catch (error) {
      return String(error.message);
    }
  });
  assert.match(offlineRefusal ?? "", /offline/iu);
  report.checks.push({ engine: "lmstudio-llmster", offlineReleaseRefused: true, sourceInstall: "unrun" });

  const acceleration = await page.evaluate(() => window.orvlet.accelerationComponents.getStatus());
  const ids = ["dflash2", "native-mtp", "gemma4-assistant", "dspark", "hybrid-ane-gpu", "external-draft"];
  assert.deepEqual(acceleration.components.map((item) => item.id), ids);
  for (const { id, releases, selected, compatibility } of acceleration.components) {
    assert.deepEqual(releases, []);
    assert.equal(selected, false);
    assert.equal(compatibility.runtimeVerified, false);
    await page.getByTestId(`acceleration-component-${id}`).waitFor();
    assert.equal(await page.getByTestId(`acceleration-install-${id}`).count(), 0);
    assert.equal(await page.getByTestId(`acceleration-select-${id}`).count(), 0);
  }
  assert.deepEqual([await hash(modelPath), await hash(externalPath)], before);
  const audit = await readFile(join(data, "v2/network-audit.jsonl"), "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  const decisions = audit.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const loopback = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
  assert.ok(decisions.every((entry) => entry.decision !== "allowed" || loopback.has(entry.host)));
  report.networkAudit = { captured: decisions.length, allowedNonLoopback: 0 };
  assert.deepEqual(await packageInputs(), report.inputs);
  report.checks.push({ acceleratorDiscovery: ids, syntheticInstallAbsent: true, syntheticSelectionAbsent: true });
  await page.getByTestId("acceleration-components-group").screenshot({ path: join(out, "acceleration-families.png") });
  report.passed = report.failures.length === 0;
} catch (error) {
  report.failures.push(error.stack ?? String(error));
} finally {
  if (app) report.exitCode = await quitDesktop(app).catch((error) => { report.failures.push(String(error)); return null; });
  if (report.exitCode !== 0 || report.failures.length) report.passed = false;
  await save();
  if (report.passed) await rm(home, { recursive: true, force: true });
  else {
    report.retainedFixtureHome = home;
    await save();
    process.exitCode = 1;
  }
}
