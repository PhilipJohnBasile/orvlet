// Run with: pnpm exec tsx --test packages/services/test/designSystemCodebase.test.ts
// Design system from a codebase (specs/design-mode.md, row 2893): bounded contained scan, then the
// reviewed tokens become an ordinary package, import and version with each token's source kept.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { extractDesignTokens } from "@orvlet/shared/design-system-extract";
import { createArtifactStore } from "../src/artifacts/artifactStore.js";
import { withDesignSystems } from "../src/artifacts/designSystems.js";

async function fixture(t: test.TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-codebase-ds-test-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const project = join(base, "project");
  await mkdir(join(project, "src"), { recursive: true });
  await mkdir(join(project, "node_modules/pkg"), { recursive: true });
  await mkdir(join(project, "dist"), { recursive: true });
  await writeFile(join(project, "src/theme.css"), ":root { --bg: #fff; --fg: #111; --accent: #36f; }\n.dark { --bg: #000; }\n");
  await writeFile(join(project, "tailwind.config.js"), "module.exports = { theme: { extend: { colors: { danger: '#c00' } } } };\n");
  await writeFile(join(project, "node_modules/pkg/x.css"), ":root { --bg: red; }");
  await writeFile(join(project, "dist/y.css"), ":root { --bg: red; }");
  await writeFile(join(project, "src/huge.css"), `:root { --x: 1px; }\n${"/* pad */\n".repeat(40_000)}`);
  const outside = join(base, "outside.css");
  await writeFile(outside, ":root { --bg: red; }");
  await symlink(outside, join(project, "src/link.css"));
  const store = withDesignSystems(createArtifactStore({ rootDir: join(base, "artifacts") }), async ({ taskId }) => taskId !== "stranger", () => 1_760_000_000_000);
  return { project, store, scope: { taskId: "task-1", workspacePath: project } };
}

test("the scan reads theme files only, never node_modules, dist, links or oversized files", async (t) => {
  const { store, scope } = await fixture(t);
  const scan = await store.scanDesignSystemSources!(scope);
  assert.deepEqual(scan.files.map((file) => file.path).sort(), ["src/theme.css", "tailwind.config.js"]);
  assert.ok(scan.warnings.some((warning) => warning.includes("src/huge.css")));
  await assert.rejects(store.scanDesignSystemSources!({ ...scope, taskId: "stranger" }), /does not belong/);
});

test("publishing creates a package, a version and keeps each token's source in the manifest", async (t) => {
  const { store, scope, project } = await fixture(t);
  const { files } = await store.scanDesignSystemSources!(scope);
  const tokens = extractDesignTokens(files).tokens.map((token) => (token.name === "color-accent" ? { ...token, value: "#ff00aa" } : token));
  const result = await store.publishCodebaseDesignSystem!({ ...scope, name: "My Codebase", tokens });
  assert.equal(result.created, true);
  assert.equal(result.record.systemId, "my-codebase");
  assert.equal(result.record.version, "1.0.0");
  assert.equal(result.record.tokens["color-accent"], "#ff00aa");
  assert.equal(result.record.tokens["color-background-dark"], "#000");
  const manifest = JSON.parse(await readFile(join(project, "design/systems/my-codebase/package/design-system.json"), "utf8"));
  assert.deepEqual(manifest.sources["color-background"], { path: "src/theme.css", line: 1 });
  assert.deepEqual(manifest.sources["color-danger"].path, "tailwind.config.js");
  const css = await readFile(join(project, "design/systems/my-codebase/versions/1.0.0/tokens.css"), "utf8");
  assert.match(css, /--ds-color-accent: #ff00aa;/);
  const listed = await store.listDesignSystems!(scope);
  assert.deepEqual(listed[0]?.versions, ["1.0.0"]);
  // Publishing again with the same id makes the next version instead of failing.
  const again = await store.publishCodebaseDesignSystem!({ ...scope, name: "My Codebase", tokens: [{ name: "color-accent", value: "#00ff00" }] });
  assert.equal(again.record.version, "1.1.0");
});

test("unsafe values and empty token lists are refused before anything is written", async (t) => {
  const { store, scope, project } = await fixture(t);
  await assert.rejects(store.publishCodebaseDesignSystem!({ ...scope, tokens: [] }), /no tokens/);
  await assert.rejects(store.publishCodebaseDesignSystem!({ ...scope, tokens: [{ name: "color-x", value: "url(https://x.test/a.png)" }] }), /could load a resource/);
  await assert.rejects(readFile(join(project, "design/systems/codebase-design-system/package/design-system.json")));
});
