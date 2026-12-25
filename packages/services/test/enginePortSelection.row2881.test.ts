import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePortDesignTargets, portGameDesign } from "../src/game-studio/portDesign.js";
import { createEngineTools } from "../src/game-studio/engineTools.js";

const design = { title: "Ember Run", summary: "Run right, collect all three embers and reach the beacon." };
const fixture = async (t: { after(fn: () => Promise<void>): void }) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-port-selection-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
};

test("invalid target selection refuses before creating files or invoking a compiler", async t => {
  const root = await fixture(t); const out = join(root, "ports");
  const previous = process.env.PATH; process.env.PATH = "";
  try {
    await assert.rejects(portGameDesign(out, design, { cacheDir: join(root, "cache"), env: process.env, targets: ["unreviewed-target"] } as never), /target/iu);
    assert.deepEqual(await readdir(root), []);
  } finally { process.env.PATH = previous; }
});

test("an existing output refuses without overwriting its files", async t => {
  const root = await fixture(t); const out = join(root, "ports"); await mkdir(out);
  await writeFile(join(out, "matrix.md"), "existing user matrix");
  const previous = process.env.PATH; process.env.PATH = "";
  try {
    await assert.rejects(portGameDesign(out, design, { cacheDir: join(root, "cache"), env: process.env }), { code: "EEXIST" });
    assert.deepEqual(await readdir(out), ["matrix.md"]);
    assert.equal(await readFile(join(out, "matrix.md"), "utf8"), "existing user matrix");
  } finally { process.env.PATH = previous; }
});

test("MCP port admission never redirects an escaped parent to the workspace root", async t => {
  const root = await fixture(t); const outside = await fixture(t); await symlink(outside, join(root, "outside"));
  const tool = createEngineTools({ root, cacheDir: join(root, "cache"), env: process.env }).tools.find(tool => tool.name === "engine_port_design")!;
  const previous = process.env.PATH; process.env.PATH = "";
  try {
    await assert.rejects(tool.run({ dir: "outside/ports", ...design, targets: ["game-boy", "game-boy-advance"] }), /outside the project/iu);
    assert.deepEqual(await readdir(root), ["outside"]);
    assert.deepEqual(await readdir(outside), []);
  } finally { process.env.PATH = previous; }
});

test("target admission keeps explicit order, preserves defaults and refuses ambiguous selections", () => {
  assert.deepEqual(parsePortDesignTargets(undefined), ["macos-native", "game-boy", "game-boy-advance", "web"]);
  assert.deepEqual(parsePortDesignTargets(["game-boy-advance", "macos-native"]), ["game-boy-advance", "macos-native"]);
  for (const selection of [[], ["web", "web"], ["web", "missing"], "web", null, ["web", "game-boy", "game-boy-advance", "macos-native", "web"]]) {
    assert.throws(() => parsePortDesignTargets(selection), /target/iu);
  }
});
