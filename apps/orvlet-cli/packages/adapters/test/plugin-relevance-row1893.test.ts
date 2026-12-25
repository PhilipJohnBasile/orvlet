// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/plugin-relevance-row1893.test.ts
// specs/plugin-recommendations.md, "Suggested for this folder" (row 1893): declared relevance
// signals (file patterns, CLI tools) are matched against a real folder on disk.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { matchPluginRelevance, parsePluginRelevance, scanWorkspaceSignals } from "../src/plugins/plugin-relevance.ts";

async function workspace(t: test.TestContext, files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-relevance-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
}

test("declared signals are bounded and normalized", () => {
  assert.deepEqual(parsePluginRelevance({ filePatterns: ["**/*.tf", "", 3, "Dockerfile"], cliTools: ["Terraform", "kubectl"] }), {
    filePatterns: ["**/*.tf", "Dockerfile"],
    cliTools: ["terraform", "kubectl"],
  });
  assert.deepEqual(parsePluginRelevance({ files: ["*.py"], tools: ["ruff"] }), { filePatterns: ["*.py"], cliTools: ["ruff"] });
  assert.equal(parsePluginRelevance({ filePatterns: [], cliTools: [] }), undefined);
  assert.equal(parsePluginRelevance("terraform"), undefined);
  assert.equal(parsePluginRelevance({ filePatterns: Array.from({ length: 50 }, (_, i) => `*.f${i}`) })?.filePatterns.length, 20);
});

test("file patterns match the folder's files; node_modules and hidden folders are not looked into", async (t) => {
  const root = await workspace(t, {
    "infra/main.tf": "",
    "README.md": "",
    "node_modules/pkg/index.tf": "",
    ".hidden/secret.tf": "",
    "src/app.py": "",
  });
  const signals = scanWorkspaceSignals(root);
  assert.deepEqual(signals.files.sort(), ["README.md", "infra/main.tf", "src/app.py"]);
  assert.deepEqual(matchPluginRelevance({ filePatterns: ["**/*.tf"], cliTools: [] }, signals), ["has files matching **/*.tf"]);
  assert.deepEqual(matchPluginRelevance({ filePatterns: ["*.py"], cliTools: [] }, signals), ["has files matching *.py"]);
  assert.deepEqual(matchPluginRelevance({ filePatterns: ["infra/*.tf"], cliTools: [] }, signals), ["has files matching infra/*.tf"]);
  assert.deepEqual(matchPluginRelevance({ filePatterns: ["*.rs", "docs/**"], cliTools: [] }, signals), []);
});

test("CLI tools are the ones the project's own scripts run", async (t) => {
  const root = await workspace(t, {
    "package.json": JSON.stringify({ scripts: { build: "tsc -b && vite build", lint: "NODE_ENV=ci oxlint .", deploy: "cd infra && terraform apply" } }),
    Makefile: "all:\n\t@cargo build --release\n\techo done\n",
    Dockerfile: "FROM node\nRUN apt-get update && npm ci\n",
    ".github/workflows/ci.yml": "jobs:\n  t:\n    steps:\n      - run: pytest -q\n      - run: |\n          ruff check .\n",
  });
  const { tools } = scanWorkspaceSignals(root);
  for (const tool of ["tsc", "vite", "oxlint", "terraform", "cargo", "npm", "apt-get", "pytest"]) {
    assert.ok(tools.has(tool), `${tool} in ${[...tools].join(",")}`);
  }
  assert.ok(!tools.has("echo") && !tools.has("cd"), "shell words are not tools");
  assert.deepEqual(matchPluginRelevance({ filePatterns: [], cliTools: ["terraform", "go"] }, scanWorkspaceSignals(root)), ["the project runs terraform"]);
});

test("an unreadable or empty folder has no signals", () => {
  const signals = scanWorkspaceSignals(join(tmpdir(), "orvlet-relevance-does-not-exist"));
  assert.deepEqual(signals.files, []);
  assert.equal(signals.tools.size, 0);
});
