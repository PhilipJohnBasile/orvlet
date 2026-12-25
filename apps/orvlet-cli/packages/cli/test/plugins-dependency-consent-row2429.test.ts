// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/plugins-dependency-consent-row2429.test.ts
// specs/plugin-sources.md, "Dependency consent": dependency step only for plugins with dependencies.
import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { runPluginsCommand } from "../src/plugins-command.ts";

const mk = (id: string) => ({ id, digest: "a".repeat(64), complete: true, files: [], findings: [], issues: [] });
function capture() {
  let value = "";
  return { stream: new Writable({ write(c, _e, cb) { value += c.toString(); cb(); } }), text: () => value };
}
function deps(closure: string[], calls: unknown[]) {
  const review = { reviewId: "11111111-1111-4111-8111-111111111111", expiresAt: Date.now() + 60_000, complete: true, plugins: closure.map(mk) };
  return {
    cwd: () => "/f",
    listPlugins: async () => ({ plugins: [{ id: "app@m", name: "app" }], diagnostics: [] }),
    installPlugin: async (p: { reviewContent?: boolean }) => {
      calls.push(p);
      if (p.reviewContent) return { installedPlugins: [], dependencyClosure: closure, diagnostics: [], contentReview: review };
      return { installedPlugins: [{ id: "app@m", name: "app", marketplace: "m", enabled: true, scope: "user", version: "1" }], dependencyClosure: closure, diagnostics: [] };
    },
  } as never;
}
async function run(closure: string[], answers: string) {
  const calls: unknown[] = []; const out = capture(); const err = capture();
  const stdin = new PassThrough() as PassThrough & { isTTY?: boolean }; stdin.isTTY = true;
  const ctx = { argv: [], stdin, stdout: out.stream, stderr: err.stream } as never;
  const p = runPluginsCommand(ctx, { json: false, force: false } as never, deps(closure, calls), ["install", "app@m"]);
  // One line per prompt, as a person would type them.
  const lines = answers.split("\n").filter(Boolean);
  lines.forEach((line, i) => setTimeout(() => stdin.write(`${line}\n`), 10 + i * 40));
  setTimeout(() => stdin.end(), 10 + lines.length * 40 + 40);
  return { code: await p, calls, err: err.text() };
}
test("no dependencies: no dependency prompt, one answer installs", async () => {
  const r = await run(["app@m"], "y\n");
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.err, /Install these dependencies/u);
});
test("dependencies: exact packages listed and consent required", async () => {
  const r = await run(["app@m", "lib@m"], "y\ny\n");
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /depends on 1 other plugin\(s\)[\s\S]*lib@m[\s\S]*Install these dependencies/u);
  assert.equal(r.calls.length, 2);
});
test("declining dependencies installs nothing", async () => {
  const r = await run(["app@m", "lib@m"], "n\n");
  assert.equal(r.code, 1);
  assert.equal(r.calls.length, 1);
});
