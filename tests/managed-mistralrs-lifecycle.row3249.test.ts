import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { managedEngineRecipe, managedEngineCompatibility } from "../packages/shared/src/managed-engine-installs.ts";
import { planManagedEngineSteps, managedEngineStartArguments } from "../packages/desktop/src/main/managedEngines/managedEngineInstaller.ts";
import { validateMistralArchive } from "../packages/desktop/src/main/managedEngines/managedMistralRecipe.ts";
import { validateMistralModel, mistralRuntimeEnvironment, mistralSandboxCommand } from "../packages/desktop/src/main/managedEngines/managedMistralRuntime.ts";
import { waitForManagedEngineReady } from "../packages/desktop/src/main/managedEngines/managedEngineStatusView.ts";
import { checkOfficialEngineRelease, revalidateOfficialEngineRelease } from "../packages/desktop/src/main/managedEngines/managedEngineUpdates.ts";

const recipe = managedEngineRecipe("mistralrs");
test("native recipe uses official pins, local GGUF and safe explicit CLI without a Rust build", () => {
  assert.equal(recipe.revisions.length, 2);
  assert.equal(managedEngineCompatibility(recipe, "linux", "x64").state, "unsupported");
  const steps = planManagedEngineSteps(recipe, recipe.revisions[1]!, "/owned", { git: "/usr/bin/git", python3: "/python" });
  assert.ok(steps.some(step => step.check === "mistral-archive" && step.network));
  assert.ok(steps.some(step => step.label.includes("license") && step.network));
  assert.ok(!steps.some(step => step.argv.some(arg => arg === "cargo" || arg === "pip")));
  const args = managedEngineStartArguments(recipe, "/owned/revision", { modelPath: "/library/model.gguf", host: "127.0.0.1", port: 8030 });
  assert.deepEqual(args.slice(0, 9), ["serve", "-m", "/library", "-f", "/library/model.gguf", "--host", "127.0.0.1", "--port", "8030"]);
  assert.ok(args.includes("--no-ui")); assert.equal(args[args.indexOf("--token-source") + 1], "none");
  assert.equal(args[args.indexOf("--agent-permission") + 1], "deny");
  for (const flag of ["--agent", "--enable-shell", "--enable-search", "--mcp-port", "--mcp-config"]) assert.ok(!args.includes(flag));
  const env = mistralRuntimeEnvironment("/owned"); assert.equal(env.HOME, "/owned/home"); assert.equal(env.MCP_CONFIG_PATH, undefined); assert.equal(env.HF_TOKEN, undefined);
  const command = mistralSandboxCommand("/owned", ["/owned/revision/bin/mistralrs", ...args], "/library/model.gguf");
  assert.match(command[2]!, /deny network-outbound/u); assert.match(command[2]!, /deny file-write\* \(subpath "\/library"\)/u); assert.doesNotMatch(command[2]!, /unix-socket/u);
});

test("readiness requires source-defined exact loaded local identity and owned listener, never static health", async () => {
  const owned = { pid: 9876, exit: undefined, exited: new Promise(() => {}) } as never;
  const row = { id: "/library", root: "/library", owned_by: "local", status: "loaded" };
  const run = (model: unknown, owners = [true, true]) => waitForManagedEngineReady({ recipe, owned, origin: "http://127.0.0.1:8030", expectedModelPath: "/library/model.gguf", ownsListener: async () => owners.shift() ?? false,
    fetchImpl: async url => { assert.equal(String(url), "http://127.0.0.1:8030/v1/models"); return new Response(JSON.stringify({ data: [model] })); }, timeoutMs: 15, pollIntervalMs: 1, quitting: () => false, within: async () => {} });
  await run(row);
  for (const bad of [{ ...row, status: "unloaded" }, { ...row, id: "default" }, { ...row, root: "foreign" }, { ...row, tools_available: true }, { ...row, mcp_servers_connected: 1 }]) await assert.rejects(run(bad), /owned loopback/u);
  await assert.rejects(run(row, [true, false]), /owned loopback/u);
});

test("Stable Preview Nightly resolve exact official Metal assets and revalidate confirmation identity", async () => {
  for (const channel of ["stable", "preview", "nightly"] as const) {
    const tag = channel === "stable" ? "v0.9.5" : channel === "preview" ? "v0.9.6-rc1" : "nightly-20261117";
    const release = { id: 123, tag_name: tag, name: tag, draft: false, prerelease: channel !== "stable", html_url: `https://github.com/EricLBuehler/mistral.rs/releases/tag/${tag}`, published_at: "2026-11-17T00:00:00Z", assets: [{ name: "mistralrs-metal-aarch64-apple-darwin.tar.gz", browser_download_url: `https://github.com/EricLBuehler/mistral.rs/releases/download/${tag}/mistralrs-metal-aarch64-apple-darwin.tar.gz`, digest: `sha256:${"a".repeat(64)}` }] };
    const fetchImpl = (async (url: string) => new Response(JSON.stringify(url.includes("/commits/") ? { sha: "b".repeat(40) } : url.includes("?per_page") ? [release] : release))) as typeof fetch;
    const result = await checkOfficialEngineRelease("mistralrs", recipe, fetchImpl, channel); assert.equal(result.state, "checked"); assert.ok(result.resolvedRevision?.artifact);
    await revalidateOfficialEngineRelease(recipe, result.resolvedRevision!, fetchImpl, new AbortController().signal);
    release.assets[0]!.digest = `sha256:${"c".repeat(64)}`;
    await assert.rejects(revalidateOfficialEngineRelease(recipe, result.resolvedRevision!, fetchImpl, new AbortController().signal), /changed after preview/u);
    release.assets = []; assert.equal((await checkOfficialEngineRelease("mistralrs", recipe, fetchImpl, channel)).state, "error");
  }
});

test("production manager native install/update/rollback, seal refusal, pending finalization and removal preserve data", async t => {
  const { omlxFixture } = await import("./fixtures/managed-omlx-fixture.row3249.ts");
  const f = await omlxFixture(); t.after(() => rm(f.directory, { recursive: true, force: true }));
  const run = promisify(execFile); const revisions = [];
  let firstArchive: Buffer | undefined;
  for (const [index, rev] of f.recipe.revisions.entries()) {
    const payload = join(f.directory, `payload${index}`); await mkdir(payload);
    await writeFile(join(payload, "mistralrs"), `#!/bin/sh\necho 'mistralrs ${rev.tag.slice(1)}'\n`); await chmod(join(payload, "mistralrs"), 0o755);
    const archive = join(f.directory, `release${index}.tgz`); await run("/usr/bin/tar", ["--format", "ustar", "-czf", archive, "-C", payload, "mistralrs"]);
    const bytes = await readFile(archive); firstArchive ??= bytes; assert.ok((await validateMistralArchive(bytes)).length);
    revisions.push({ ...rev, artifact: { url: `file://${archive}`, sha256: createHash("sha256").update(bytes).digest("hex") } });
  }
  // Mutate headers with valid checksums to exercise structural validation independently of digest checks.
  for (const [offset, value] of [[0, "/outside"], [156, "2"], [157, "target"], [345, "prefix"]] as const) {
    const tar = gunzipSync(firstArchive!); tar.write(value, offset); tar.fill(32, 148, 156); const checksum = [...tar.subarray(0, 512)].reduce((a, b) => a + b, 0); tar.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148);
    await assert.rejects(() => validateMistralArchive(gzipSync(tar)));
  }
  await assert.rejects(() => validateMistralArchive(gzipSync(gunzipSync(firstArchive!).subarray(0, 1024))));
  const python = join(f.tools, "notice-python");
  await writeFile(python, `#!${process.execPath}\nconst fs=require('node:fs'); if(fs.existsSync('${f.tools}/fail-notices')) process.exit(24); fs.writeFileSync('DEPENDENCY-NOTICES.txt','INERT fixture notices; no upstream coverage'); fs.writeFileSync('dependency-sources.json',JSON.stringify({version:1,sources:[{url:'fixture'}],gaps:[]}));\n`); await chmod(python, 0o755);
  const model = join(f.directory, "local.gguf"); const modelBytes = Buffer.alloc(32); modelBytes.write("GGUF"); modelBytes.writeUInt32LE(3, 4); await writeFile(model, modelBytes);
  await validateMistralModel(model, [f.directory]); await assert.rejects(validateMistralModel(model, [f.tools]), /library/u);
  await symlink(model, join(f.directory, "linked.gguf")); await assert.rejects(validateMistralModel(join(f.directory, "linked.gguf"), [f.directory]));
  let markerFault = true; let offline = false;
  const manager = f.manager({ recipes: [{ ...recipe, revisions }], isOffline: () => offline, tools: { git: "/usr/bin/git", python3: python }, modelLibraryRoots: async () => [f.directory], chooseModelFile: async () => model, removeIncompleteMarker: async path => { if (markerFault) throw new Error("mistral marker fixture fault"); await rm(path); } }); t.after(() => manager.dispose());
  await manager.start(); const req = { engine: "mistralrs" };
  await assert.rejects(manager.install({ ...req, revision: revisions[0]!.commit }), /marker|finalization/u); markerFault = false; await manager.chooseModel(req);
  offline = true; await assert.rejects(manager.install({ ...req, revision: revisions[1]!.commit }), /offline/iu); offline = false;
  await writeFile(join(f.tools, "fail-notices"), "incomplete license evidence");
  await assert.rejects(manager.install({ ...req, revision: revisions[1]!.commit }), /license|failed/iu); await rm(join(f.tools, "fail-notices"));
  assert.equal((await manager.status()).engines[0]!.current?.revision, revisions[0]!.commit);
  const digest = revisions[1]!.artifact.sha256; revisions[1]!.artifact.sha256 = "0".repeat(64);
  await assert.rejects(manager.install({ ...req, revision: revisions[1]!.commit }), /SHA-256/u);
  assert.equal((await manager.status()).engines[0]!.current?.revision, revisions[0]!.commit);
  revisions[1]!.artifact.sha256 = digest; await manager.install({ ...req, revision: revisions[1]!.commit }); await manager.rollback(req);
  const recordPath = join(f.root, "mistralrs", "install.json"); const record = JSON.parse(await readFile(recordPath, "utf8"));
  const executable = await readFile(record.previous.executablePath); await writeFile(record.previous.executablePath, "tampered"); await assert.rejects(manager.rollback(req), /changed|match|unrecognized/u); await writeFile(record.previous.executablePath, executable);
  await rename(model, model + ".unavailable"); await assert.rejects(manager.startEngine(req)); await rename(model + ".unavailable", model);
  const home = join(f.root, "mistralrs", "home"); await mkdir(home); await writeFile(join(home, "settings"), "preserve");
  const alien = join(record.previous.installPath, "mixed-user-file"); await writeFile(alien, "preserve"); await assert.rejects(manager.remove(req), /unknown|unrecognized/u); assert.equal(await readFile(alien, "utf8"), "preserve"); await rm(alien);
  await writeFile(recordPath, JSON.stringify({ ...record, removalPending: true })); await rm(record.current.executablePath); await assert.rejects(manager.startEngine(req), /incomplete removal/u); await manager.remove(req);
  assert.equal((await manager.status()).engines[0]!.current, undefined); assert.deepEqual(await readFile(model), modelBytes); assert.equal(await readFile(join(home, "settings"), "utf8"), "preserve"); const bundles = await readdir(join(f.root, "mistralrs", "licenses")); assert.equal(bundles.length, 2);
  for (const name of bundles) assert.match(await readFile(join(f.root, "mistralrs", "licenses", name), "utf8"), /INERT fixture notices/u);
});
