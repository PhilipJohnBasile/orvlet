// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/plugins-update-all.row2391.test.ts
// Row 2391 (specs/plugin-marketplaces.md, "Update all GitHub plugins"): `plugins update --all` updates every installed
// plugin from a GitHub marketplace, each through the content review; `plugins update <plugin>` still updates one.
import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { runPluginsCommand } from "../src/plugins-command.ts";

function capture() {
  let value = "";
  const stream = new Writable({ write(chunk, _encoding, callback) { value += chunk.toString(); callback(); } });
  return { stream, text: () => value };
}

const marketplaces = [
  { id: "gh-market", name: "gh-market", source: { source: "github", repo: "acme/plugins" }, pluginCount: 2 },
  { id: "local-market", name: "local-market", source: { source: "directory", path: "/x" }, pluginCount: 1 },
  { id: "gh-two", name: "gh-two", source: { source: "github", repo: "acme/more" }, pluginCount: 1 },
];
const installed = ["zeta@gh-market", "alpha@gh-market", "local@local-market", "beta@gh-two"].map((id) => ({
  id, name: id.split("@")[0]!, marketplace: id.split("@")[1]!, enabled: true, scope: "user", version: "1.0.0",
}));

function harness(failFor?: string) {
  const updated: string[] = [];
  const stopped: string[] = [];
  const deps = {
    cwd: () => "/fixture",
    listPlugins: async () => ({ plugins: installed, diagnostics: [] }),
    getPluginsOverview: () => ({ marketplaces, availablePlugins: [], installedPlugins: installed, restorableBuiltins: [], diagnostics: [], capability: { supported: true } }),
    updatePlugin: async (params: { pluginId: string; reviewContent?: boolean; contentReviewId?: string }) => {
      if (params.reviewContent) {
        return { installedPlugins: installed, diagnostics: [], previousVersion: "1.0.0", contentReview: { reviewId: `r-${params.pluginId}`, expiresAt: Date.now() + 60_000, complete: true, plugins: [{ id: params.pluginId, digest: "a".repeat(64), complete: true, files: [], findings: [], issues: [] }] } };
      }
      updated.push(params.pluginId);
      const diagnostics = params.pluginId === failFor ? [{ severity: "error", code: "boom", message: "network down" }] : [];
      return { installedPlugins: installed.map((plugin) => (plugin.id === params.pluginId ? { ...plugin, version: "1.1.0" } : plugin)), diagnostics, previousVersion: "1.0.0" };
    },
    stopPlugin: async (id: string) => { stopped.push(id); },
  } as never;
  return { deps, updated, stopped };
}

async function run(args: string[], deps: never, flags: { all?: boolean } = {}) {
  const stdout = capture();
  const stderr = capture();
  const stdin = new PassThrough() as PassThrough & { isTTY?: boolean };
  stdin.isTTY = true;
  const ctx = { argv: [], stdin, stdout: stdout.stream, stderr: stderr.stream } as never;
  const command = runPluginsCommand(ctx, { json: false, force: false } as never, deps, args, flags as never);
  const timer = setInterval(() => stdin.write("y\n"), 10);
  const code = await command;
  clearInterval(timer);
  return { code, out: stdout.text(), err: stderr.text() };
}

test("update --all updates only GitHub-installed plugins, in name order, and stops nothing", async () => {
  const h = harness();
  const result = await run(["update"], h.deps, { all: true });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(h.updated, ["alpha@gh-market", "beta@gh-two", "zeta@gh-market"]);
  assert.deepEqual(h.stopped, []);
  assert.match(result.out, /Updated plugin alpha@gh-market from 1\.0\.0 to 1\.1\.0/u);
});

test("one failing plugin does not stop the rest and the exit code is 1", async () => {
  const h = harness("beta@gh-two");
  const result = await run(["update"], h.deps, { all: true });
  assert.equal(result.code, 1);
  assert.deepEqual(h.updated, ["alpha@gh-market", "beta@gh-two", "zeta@gh-market"]);
  assert.match(result.err, /Failed to update plugin beta@gh-two/u);
});

test("a named plugin still updates alone, and update with no plugin and no --all is a usage error", async () => {
  const h = harness();
  const named = await run(["update", "zeta@gh-market"], h.deps);
  assert.equal(named.code, 0, named.err);
  assert.deepEqual(h.updated, ["zeta@gh-market"]);
  const bare = await run(["update"], harness().deps);
  assert.notEqual(bare.code, 0);
});
