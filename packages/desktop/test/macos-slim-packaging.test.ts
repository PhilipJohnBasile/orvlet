import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readlink, rm, truncate, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { gunzipSync } from "node:zlib";
import { deduplicatePackagedRemoteAgent, resolveRemoteAssetExtraResources } from "../electron-builder.config.js";
import { pruneRuntimePackageFiles } from "../scripts/asar-runtime-package-prune.mjs";
import { resolveNativeSearchReleasePlan } from "../../../scripts/native-search-tools-config.mjs";
import { resolveRemoteNativeSearchPrebuiltPlan } from "../../../scripts/remote-native-search-tools-config.mjs";
import { noticesFileName, stageElectronNotices } from "../../../scripts/third-party-notices.mjs";

const desktopDir = resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);

async function scratch(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-slim-packaging-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function fixture(root: string, path: string, text = path) {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
  return file;
}

test("the default package omits optional resource packs and the external SDK", () => {
  const flags = [
    "ORVLET_BUNDLE_OPTIONAL_PACKS",
    "ORVLET_BUNDLE_ENGINE_SDK",
    "ORVLET_BUNDLE_REMOTE_ASSETS",
  ];
  const packs = ["office-addin-v153-row761", "ble-buddy", "ios-simulator-viewer", "media-mcp", "game-tools-mcp"];
  for (const value of ["0", "1"]) {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import config from "./electron-builder.config.js";
      console.log(JSON.stringify({ files: config.files, resources: config.extraResources }));
    `], {
      cwd: desktopDir,
      env: { ...process.env, ...Object.fromEntries(flags.map((flag) => [flag, value])) },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const { files, resources } = JSON.parse(result.stdout.trim().split("\n").at(-1)!);
    const byDestination = new Map<string, { filter: string[] }>(
      resources.map((resource: { to: string }) => [resource.to, resource]),
    );
    for (const pack of packs) assert.equal(byDestination.has(pack), value === "1", pack);
    assert.equal(byDestination.get("orvlet-engine")?.filter.includes("!sdk/**"), value === "0");
    assert.deepEqual(byDestination.get("tools/orvlet-search")?.filter, ["orvlet-search"]);
    assert.deepEqual(byDestination.get("tools/ripgrep")?.filter, ["rg", "SOURCES.json", "THIRD-PARTY-NOTICES.txt"]);
    assert.ok(!byDestination.has("tools/bfs") && !byDestination.has("tools/ugrep"));
    assert.ok(files.includes("!out/tsconfig*.tsbuildinfo"));
    assert.ok(files.includes("!node_modules/node-addon-api/**"));
    if (value === "0") assert.ok(!byDestination.has("remote-assets"));
  }
});

test("the opt-in remote release keeps root notices, the shared agent and supported tools", async (t) => {
  const root = await scratch(t);
  assert.deepEqual(resolveRemoteAssetExtraResources(root, {}), []);
  const enabled = { ORVLET_BUNDLE_REMOTE_ASSETS: "1" };
  assert.deepEqual(resolveRemoteAssetExtraResources(join(root, "absent"), enabled), []);
  const legacyResources = resolveRemoteAssetExtraResources(root, enabled);
  assert.equal(legacyResources[1]?.to, `remote-assets/${noticesFileName}`);
  const { FileMatcher } = require("app-builder-lib/out/fileMatcher.js");
  const createFilter = (patterns: string[] | undefined) =>
    new FileMatcher(root, "remote-assets", (value: string) => value, patterns).createFilter();
  const legacyAgent = await fixture(root, "orvlet/darwin-arm64/orvlet.cjs");
  assert.equal(createFilter(legacyResources[0]?.filter)(legacyAgent, lstatSync(legacyAgent)), true);
  await fixture(root, noticesFileName);
  await fixture(root, "orvlet/orvlet.cjs");
  const resources = resolveRemoteAssetExtraResources(root, enabled);
  assert.equal(resources.length, 1);
  const filter = createFilter(resources[0]?.filter);
  for (const [path, keep] of [
    [noticesFileName, true],
    ["orvlet/orvlet.cjs", true],
    ["orvlet/packages/plugin/docs/README.md", true],
    [`orvlet/packages/plugin/${noticesFileName}`, true],
    ["orvlet/darwin-arm64/orvlet.cjs", false],
    [`server/${noticesFileName}`, false],
    [`node-pty/linux-x64/${noticesFileName}`, false],
    ["node/linux-x64/node", false],
    ["tools/darwin-arm64/bfs/bfs", false],
    ["tools/darwin-arm64/ugrep/ugrep", false],
    ["tools/darwin-arm64/ripgrep/rg", true],
    ["tools/linux-x64/ugrep/ugrep", true],
  ] as const) {
    const file = await fixture(root, path);
    assert.equal(filter(file, lstatSync(file)), keep, path);
  }
});

test("optional remote packaging shares the desktop agent only when the bytes match", async (t) => {
  const resources = await scratch(t);
  const local = await fixture(resources, "orvlet/orvlet.cjs", "local");
  const remote = await fixture(resources, "remote-assets/orvlet/orvlet.cjs", "other");
  assert.equal(await deduplicatePackagedRemoteAgent(resources), false);
  assert.equal(await readFile(remote, "utf8"), "other");
  await writeFile(remote, "local");
  assert.equal(await deduplicatePackagedRemoteAgent(resources), true);
  assert.equal(await readlink(remote), "../../orvlet/orvlet.cjs");
  assert.deepEqual(await readFile(remote), await readFile(local));
});

test("archive pruning preserves runtime files, nested manifests and attribution", async (t) => {
  const root = await scratch(t);
  const removed = [
    "node_modules/pngjs/browser.js",
    "node_modules/playwright-core/lib/vite/traceViewer/index.html",
    "node_modules/example/src/index.ts",
    "node_modules/example/index.d.ts",
    "node_modules/example/index.d.mts",
    "node_modules/example/index.d.cts",
    "node_modules/example/index.js.map",
    "node_modules/example/test/fixture.js",
    "node_modules/example/tests/fixture.js",
    "node_modules/example/__tests__/fixture.js",
    "node_modules/example/docs/index.js",
    "node_modules/example/node_modules/zod/src/index.ts",
  ];
  const kept = [
    "out/tests/fixture.js",
    "node_modules/pngjs/lib/png.js",
    "node_modules/playwright-core/lib/generated/injectedScriptSource.js",
    "node_modules/example/index.js",
    "node_modules/example/index.cjs",
    "node_modules/example/index.mjs",
    "node_modules/example/binding.node",
    "node_modules/example/parser.wasm",
    "node_modules/example/data.json",
    "node_modules/example/docs/LICENSE.txt",
    "node_modules/example/docs/NOTICE.map",
    "node_modules/example/docs/COPYING",
    "node_modules/example/node_modules/zod/package.json",
    "node_modules/example/node_modules/zod/index.cjs",
  ];
  for (const path of [...removed, ...kept]) await fixture(root, path);
  assert.deepEqual(pruneRuntimePackageFiles(root), {
    removedFiles: removed.length,
    removedBytes: removed.reduce((total, path) => total + Buffer.byteLength(path), 0),
  });
  for (const path of removed) assert.equal(existsSync(join(root, path)), false, path);
  for (const path of kept) assert.equal(await readFile(join(root, path), "utf8"), path);
  assert.deepEqual(pruneRuntimePackageFiles(root), { removedFiles: 0, removedBytes: 0 });
});

test("standalone producers and Linux remote tools retain their search plans", () => {
  const mac = { platform: "darwin", arch: "arm64" };
  assert.deepEqual(resolveNativeSearchReleasePlan(mac).extraResourceToolIds, ["bfs", "ugrep"]);
  assert.deepEqual(resolveRemoteNativeSearchPrebuiltPlan(mac).runtimeToolIds, ["ripgrep"]);
  assert.deepEqual(resolveRemoteNativeSearchPrebuiltPlan({ platform: "linux", arch: "x64" }).runtimeToolIds,
    ["bfs", "ugrep", "ripgrep"]);
});

test("the installed Chromium notice is deterministic, lossless and hashed with provenance", async (t) => {
  const root = await scratch(t);
  const resources = join(root, "Resources");
  const chromium = "<html>Complete original notices</html>\n";
  await fixture(root, "LICENSE", "Electron MIT license");
  await fixture(root, "LICENSES.chromium.html", chromium);
  await stageElectronNotices(root, resources, "41.0.3");
  const noticeDir = join(resources, "licenses/electron");
  const compressed = await readFile(join(noticeDir, "LICENSES.chromium.html.gz"));
  const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
  assert.equal(gunzipSync(compressed).toString(), chromium);
  assert.deepEqual(JSON.parse(await readFile(join(noticeDir, "SOURCES.json"), "utf8")).records, [
    { file: "LICENSE", sha256: sha256("Electron MIT license") },
    { file: "LICENSES.chromium.html.gz", sha256: sha256(compressed), uncompressedSha256: sha256(chromium) },
  ]);
  assert.ok(!existsSync(join(noticeDir, "LICENSES.chromium.html")));
  await stageElectronNotices(root, resources, "41.0.3");
  assert.deepEqual(await readFile(join(noticeDir, "LICENSES.chromium.html.gz")), compressed);
});

test("the size gate accepts exactly 180 MiB and honors an explicit override", async (t) => {
  const root = await scratch(t);
  const limit = 180 * 1024 * 1024;
  for (const extension of ["dmg", "zip"]) {
    const file = await fixture(root, `Orvlet.${extension}`);
    const audit = (...args: string[]) => spawnSync(process.execPath, [
      fileURLToPath(new URL("../scripts/audit-bundle-size.mjs", import.meta.url)),
      "--artifact-path", file, ...args,
    ], { encoding: "utf8" });
    await truncate(file, limit);
    assert.equal(audit().status, 0);
    await truncate(file, limit + 1);
    assert.match(audit().stderr, /exceeds 180 MiB/u);
    assert.equal(audit("--limit-mb", "181").status, 0);
  }
});
