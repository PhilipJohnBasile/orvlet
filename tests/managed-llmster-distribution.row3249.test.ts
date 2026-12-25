import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectLlmsterInstaller, inspectOfficialLlmsterDistribution, LLMSTER_INSTALLER_URL } from "../packages/desktop/src/main/managedEngines/managedLlmsterDistribution.ts";
import { checkOfficialEngineRelease } from "../packages/desktop/src/main/managedEngines/managedEngineUpdates.ts";
import { createManagedEngineManager } from "../packages/desktop/src/main/managedEngines/managedEngineManager.ts";

const installer = await readFile(new URL("./fixtures/llmster-installer-identity.row3249.txt", import.meta.url), "utf8");
const digest = "a".repeat(128);
const checksumUrl = "https://llmster.lmstudio.ai/download/0.1.0-2-darwin-arm64.full.sha512";
function fixture(requests: string[]): typeof fetch {
  return (async (url, options) => {
    requests.push(String(url));
    assert.equal(options?.redirect, "error");
    assert.equal(options?.credentials, "omit");
    assert.ok(options?.signal);
    assert.ok([LLMSTER_INSTALLER_URL, checksumUrl].includes(String(url)));
    return new Response(String(url) === LLMSTER_INSTALLER_URL ? installer : digest + "\n");
  }) as typeof fetch;
}

test("official distribution resolves an artifact identity without inventing a Git commit or daemon version", async () => {
  const requests: string[] = [];
  const result = await checkOfficialEngineRelease("lmstudio-llmster", undefined, fixture(requests));
  assert.deepEqual(requests, [LLMSTER_INSTALLER_URL, checksumUrl]);
  assert.equal(result.state, "checked");
  assert.equal(result.latest?.tag, "0.1.0-2");
  assert.equal(result.resolvedRevision?.commit, `sha512-${digest}`);
  assert.equal(result.resolvedRevision?.artifact?.sha512, digest);
  assert.equal(result.resolvedRevision?.artifact?.sha256, undefined);
  assert.equal(result.resolvedRevision?.officialRelease, undefined);
  for (const channel of ["preview", "nightly"] as const) {
    const result = await inspectOfficialLlmsterDistribution(async () => { throw new Error("must not fetch"); }, channel);
    assert.equal(result.state, "unknown");
    assert.equal(result.latest, undefined);
  }
});

test("changed installer identity, nonliteral data and unsupported platforms fail closed", () => {
  assert.match(inspectLlmsterInstaller(installer, "darwin-arm64").artifactUrl, /darwin-arm64/u);
  for (const modified of [installer + '\nAPP_VERSION="9.9.9"', installer.replace('0.1.0-2', '$(touch /tmp/unwanted)'), installer.replace('llmster.lmstudio.ai/download', 'evil.invalid/download'), installer.replace('APP_VARIANT="full"', 'APP_VARIANT="lite"'), installer + "x".repeat(65536)]) {
    assert.throws(() => inspectLlmsterInstaller(modified, "darwin-arm64"));
  }
  for (const unsupported of ["darwin-x64", "linux-arm64", "linux-x64"]) {
    assert.throws(() => inspectLlmsterInstaller(installer, unsupported as "darwin-arm64"), /Apple Silicon/u);
  }
});

test("checksum and streamed metadata bounds refuse corruption, HTTP errors and missing bodies without retry", async () => {
  for (const checksum of ["a".repeat(127), "b".repeat(129), digest + " file.tar.gz", "z".repeat(128), "x".repeat(257)]) {
    const result = await inspectOfficialLlmsterDistribution((async url => new Response(String(url) === LLMSTER_INSTALLER_URL ? installer : checksum)) as typeof fetch, "stable");
    assert.equal(result.state, "error");
  }
  for (const response of [new Response("", { status: 429 }), new Response(null), new Response("x".repeat(65537)), new Response("x", { headers: { "content-length": "65537" } })]) {
    let calls = 0;
    const result = await inspectOfficialLlmsterDistribution((async () => { calls++; return response; }) as typeof fetch, "stable");
    assert.equal(result.state, "error"); assert.equal(calls, 1);
  }
});

test("production owner keeps inspection explicit and offline aware; lifecycle commands reject unadmitted engine", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "llmster-metadata-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const requests: string[] = [];
  let offline = false;
  const manager = createManagedEngineManager({ root, recipes: [], logger: { info() {}, warn() {} }, isExecutable: async () => false, readEnvironment: async () => ({}), isOffline: () => offline, fetchImpl: fixture(requests), spawnProcess: () => { throw new Error("must not spawn"); } });
  t.after(() => manager.dispose());
  await manager.start(); await manager.status(); assert.deepEqual(requests, []);
  for (const command of ["preview", "install", "startEngine", "stopEngine", "rollback", "remove"] as const) await assert.rejects(manager[command]({ engine: "lmstudio-llmster" }));
  const status = await manager.checkForUpdates();
  assert.equal(status.updates?.rows.find(r => r.id === "lmstudio-llmster")?.state, "checked");
  assert.deepEqual(requests.filter(url => url.includes("lmstudio.ai")), [LLMSTER_INSTALLER_URL, checksumUrl]);
  const count = requests.length;
  await manager.checkForUpdates(); assert.equal(requests.length, count);
  offline = true; await manager.checkForUpdates(); assert.equal(requests.length, count);
});
