// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  appendFile, chmod, copyFile, cp, lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import {
  assertPackagedSearchTools,
  assertSearchToolSignature,
  desktopSearchResources,
} from "../packages/desktop/scripts/agent-ripgrep-package-assets.mjs";
import { stageAgentBundle } from "../packages/desktop/scripts/stage-agent-bundle.mjs";
import { resolveNativeSearchPrebuiltPlan } from "../scripts/native-search-tools-config.mjs";
import { prepareNativeSearchTools } from "../scripts/prepare-native-search-tools.mjs";

const checkout = resolve(import.meta.dirname, "..");
const { FileMatcher } = createRequire(import.meta.url)("app-builder-lib/out/fileMatcher.js");
const platformKey = "darwin-arm64";
const search = "orvlet-search/orvlet-search";
const rg = "ripgrep/rg";
const sources = "ripgrep/SOURCES.json";
const notices = "ripgrep/THIRD-PARTY-NOTICES.txt";
const binaries = [search, rg];
const required = [...binaries, sources, notices];
let seed;

before(async () => {
  seed = await mkdtemp(join(tmpdir(), "orvlet-search-seed-"));
  // Exercise the repository archive and actual native notices without relying on a local desktop build.
  const plan = resolveNativeSearchPrebuiltPlan({ platform: "darwin", arch: "arm64", outputDir: join(seed, "tools") });
  await prepareNativeSearchTools({
    prebuiltPlan: { ...plan, artifacts: plan.artifacts.filter((item) => item.toolId === "ripgrep") },
  });
  await mkdir(join(seed, "tools/orvlet-search"));
  await copyFile(join(checkout, "packages/desktop/native", search), join(seed, "tools", search));
  await cp(join(checkout, "third-party/native-search"), join(seed, "third-party/native-search"), { recursive: true });
  await mkdir(join(seed, "scripts"));
  for (const file of ["native-search-tools-config.mjs", "remote-native-search-tools-config.mjs"]) {
    await copyFile(join(checkout, "scripts", file), join(seed, "scripts", file));
  }
});

after(async () => {
  if (seed) await rm(seed, { recursive: true, force: true });
});

async function fixture(t) {
  const repoRoot = await mkdtemp(join(tmpdir(), "orvlet-search-package-"));
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  const resourcesDir = join(repoRoot, "Orvlet.app/Contents/Resources");
  const staged = join(repoRoot, "packages/desktop/bundled-tools", platformKey);
  const packaged = join(resourcesDir, "tools");
  for (const dir of ["scripts", "third-party"]) await symlink(join(seed, dir), join(repoRoot, dir), "dir");
  await cp(join(seed, "tools"), staged, { recursive: true });
  await mkdir(join(resourcesDir, "orvlet"), { recursive: true });
  await writeFile(join(resourcesDir, "orvlet/orvlet.cjs"), "/* agent */\n");
  const options = { repoRoot, platformKey, resourcesDir };
  for (const set of desktopSearchResources(options)) {
    const destination = join(resourcesDir, set.to);
    await mkdir(destination, { recursive: true });
    const include = new FileMatcher(set.from, destination, (file) => file, set.filter).createFilter();
    for (const name of [...set.filter, "unrelated.map", "secret.txt", ".bundle-meta.json"]) {
      const path = join(set.from, name);
      if (!set.filter.includes(name)) await writeFile(path, "unused");
      if (include(path, await lstat(path))) await copyFile(path, join(destination, name));
    }
  }
  return { ...options, staged, packaged };
}

test("clean staging removes obsolete search artifacts from the JavaScript agent", async (t) => {
  const { repoRoot } = await fixture(t);
  const bundle = join(repoRoot, "apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
  const agent = join(repoRoot, "packages/desktop/bundled-agents", platformKey, "orvlet");
  await mkdir(dirname(bundle), { recursive: true });
  await writeFile(bundle, "new agent");
  await mkdir(join(agent, "node_modules/ripgrep"), { recursive: true });
  await writeFile(join(agent, "orvlet-search"), "stale");
  const result = stageAgentBundle({ repoRoot, platformKey, log() {} });
  assert.equal(await readFile(result.stagedBundlePath, "utf8"), "new agent");
  for (const name of ["node_modules", "orvlet-search"]) {
    await assert.rejects(lstat(join(agent, name)), { code: "ENOENT" });
  }
});

test("stock copier selects both tools and only the reviewed notices", async (t) => {
  const c = await fixture(t);
  assert.deepEqual(desktopSearchResources(c).map((set) => set.to), ["tools/orvlet-search", "tools/ripgrep"]);
  await assertPackagedSearchTools(c);
  assert.throws(() => desktopSearchResources({ ...c, platformKey: "darwin-x64" }), /Unsupported/);
});

for (const rel of required) {
  for (const location of ["staged", "packaged"]) {
    test(location + " file is required: " + rel, async (t) => {
      const c = await fixture(t);
      await unlink(join(c[location], rel));
      await assert.rejects(assertPackagedSearchTools(c));
    });
    test(location + " link cannot replace " + rel, async (t) => {
      const c = await fixture(t);
      const path = join(c[location], rel);
      const real = join(c.repoRoot, "real-resource");
      await rename(path, real);
      await symlink(real, path);
      await assert.rejects(assertPackagedSearchTools(c), /ordinary search resource/);
    });
  }
  test("changed packaged bytes are rejected: " + rel, async (t) => {
    const c = await fixture(t);
    await appendFile(join(c.packaged, rel), "changed");
    await assert.rejects(assertPackagedSearchTools(c), /differs from staging/);
  });
}

for (const rel of binaries) {
  for (const location of ["staged", "packaged"]) {
    test(location + " helper requires execute permission: " + rel, async (t) => {
      const c = await fixture(t);
      await chmod(join(c[location], rel), 0o644);
      await assert.rejects(assertPackagedSearchTools(c), { code: "EACCES" });
    });
  }
  for (const [what, offset, value] of [["format", 0, 0], ["architecture", 4, 0x01000007], ["type", 12, 6]]) {
    test("matching copies with the wrong " + what + " are refused: " + rel, async (t) => {
      const c = await fixture(t);
      const bytes = await readFile(join(c.staged, rel));
      bytes.writeUInt32LE(value, offset);
      for (const dir of [c.staged, c.packaged]) await writeFile(join(dir, rel), bytes);
      await assert.rejects(assertPackagedSearchTools(c), /Mach-O/);
    });
  }
}

for (const rel of ["orvlet-search", "node_modules/ripgrep", "plugins/example/node_modules/x"]) {
  test("the excluded agent tree refuses " + rel, async (t) => {
    const c = await fixture(t);
    await mkdir(join(c.resourcesDir, "orvlet", rel), { recursive: true });
    await assert.rejects(assertPackagedSearchTools(c), /unsigned agent directory|node_modules/);
  });
}

for (const rel of ["orvlet", "tools", "tools/ripgrep", "tools/orvlet-search"]) {
  test("a symlink cannot redirect the packaged " + rel + " directory", async (t) => {
    const c = await fixture(t);
    const path = join(c.resourcesDir, rel);
    await rename(path, path + ".real");
    await symlink(path + ".real", path, "dir");
    await assert.rejects(assertPackagedSearchTools(c), /ordinary search directory/);
  });
}

for (const rel of [sources, notices]) {
  test("identically altered staged and packaged native notices are rejected: " + rel, async (t) => {
    const c = await fixture(t);
    for (const dir of [c.staged, c.packaged]) await appendFile(join(dir, rel), "tampered");
    await assert.rejects(assertPackagedSearchTools(c), /Incorrect native search/);
  });
}

test("a modified rg cannot self-certify by rewriting both source records", async (t) => {
  const c = await fixture(t);
  for (const dir of [c.staged, c.packaged]) {
    await appendFile(join(dir, rg), "tampered");
    const record = JSON.parse(await readFile(join(dir, sources), "utf8"));
    record.binary.sha256 = createHash("sha256").update(await readFile(join(dir, rg))).digest("hex");
    await writeFile(join(dir, sources), JSON.stringify(record, null, 2) + "\n");
  }
  await assert.rejects(assertPackagedSearchTools(c), /Unexpected ripgrep executable/);
});

for (const magic of ["cffaedfe", "feedface", "cafebabe", "bfbafeca"]) {
  test("the excluded agent tree refuses nested native code " + magic, async (t) => {
    const c = await fixture(t);
    const plugin = join(c.resourcesDir, "orvlet/plugins/example");
    await mkdir(plugin, { recursive: true });
    await writeFile(join(plugin, "entry.js"), Buffer.from(magic, "hex"));
    await assert.rejects(assertPackagedSearchTools(c), /Native code in unsigned agent/);
  });
}

test("the excluded agent tree refuses a symlink to a native tool", async (t) => {
  const c = await fixture(t);
  await symlink(join(c.packaged, search), join(c.resourcesDir, "orvlet/plugin"));
  await assert.rejects(assertPackagedSearchTools(c), /ordinary file in the unsigned agent/);
});

const host = [
  "CodeDirectory v=20500 flags=0x10000(runtime)",
  "Authority=Developer ID Application: Test Publisher (A1B2C3D4E5)",
  "TeamIdentifier=A1B2C3D4E5",
  "Timestamp=Dec 12, 2026 at 1:00:00 PM",
].join("\n");
const entitlements = '<?xml version="1.0"?><!DOCTYPE plist PUBLIC "test" "test"><plist version="1.0"><dict/></plist>';
const local = "CodeDirectory flags=0x2(adhoc)\nSignature=adhoc";
const linker = local.replace("(adhoc)", "(adhoc,linker-signed)");

test("signed tools match the app with empty or absent entitlements", () => {
  assertSearchToolSignature({ host, helper: host, entitlements });
  assertSearchToolSignature({ host, helper: host, entitlements: entitlements.replace("<dict/>", "<dict></dict>") });
  assertSearchToolSignature({ host: local, helper: local, entitlements: "", adHoc: true });
});

for (const [reason, details, error] of [
  ["linker signature", { host: local, helper: linker, adHoc: true }, /linker signature/],
  ["ad hoc release", { host: local, helper: local }, /Developer ID/],
  ["mixed local signatures", { host: local, helper: host, adHoc: true }, /ad hoc/],
  ["wrong team", { helper: host.replaceAll("A1B2C3D4E5", "B1C2D3E4F5") }, /identities differ/],
  ["different authority", { helper: host.replace("Test Publisher", "Other Publisher") }, /identities differ/],
  ["no runtime", { helper: host.replace("(runtime)", "") }, /Hardened runtime/],
  ["no timestamp", { helper: host.split("\nTimestamp=")[0] }, /timestamp/],
  ["extra keys", { entitlements: entitlements.replace("<dict/>", "<dict><key>extra</key><true/></dict>") }, /entitlements/],
  ["malformed entitlements", { entitlements: "malformed" }, /entitlements/],
]) {
  test("signed search tool rejects " + reason, () => {
    assert.throws(() => assertSearchToolSignature({ host, helper: host, entitlements, ...details }), error);
  });
}
