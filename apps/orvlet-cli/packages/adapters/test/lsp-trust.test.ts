// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/lsp-trust.test.ts
// Folder trust for the agent's lsp_* tools (specs/lsp.md, "Folder trust"): servers run project code,
// so none starts in a folder without an explicit "trusted" decision, and revoking trust stops them.
// Uses the same trust check the runtime wires in (`@orvlet/shared/language-servers-node`).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ExecutableLocator,
  folderTrustFilePath,
  isLanguageServerFolderTrusted,
  watchFolderTrustFile,
} from "@orvlet/shared/language-servers-node";
import { LspServerPool, disposeLspServerPool } from "../src/lsp/index.ts";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-lsp-server.mjs");

async function writeTrust(home: string, folders: Record<string, "trusted" | "untrusted">, migrated = true): Promise<void> {
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  const entries = Object.fromEntries(Object.entries(folders).map(([key, decision]) => [key, { decision, decidedAt: 1, source: "prompt" }]));
  await writeFile(join(home, ".orvlet", "cli", "folder-trust.json"), JSON.stringify({ version: 1, ...(migrated ? { migrated: true } : {}), folders: entries }));
}

async function setup(extraEnv: NodeJS.ProcessEnv = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-lsp-trust-")));
  const home = join(base, "home");
  const root = join(base, "project");
  await mkdir(home, { recursive: true });
  await mkdir(root, { recursive: true });
  const statePath = join(base, "starts.log");
  const userConfigPath = join(base, "lsp.json");
  await writeFile(
    userConfigPath,
    JSON.stringify({
      servers: {
        fake: { command: process.execPath, args: [FIXTURE], extensionToLanguage: { ".fake": "fake" }, env: { FAKE_LSP_STATE: statePath } },
      },
    }),
  );
  const env = { PATH: "", HOME: home, ...extraEnv };
  const trustFilePath = folderTrustFilePath(env);
  const pool = new LspServerPool({
    userConfigPath,
    env,
    searchDirectories: [],
    isWorkspaceTrusted: (workspace) =>
      isLanguageServerFolderTrusted({
        trustFilePath,
        workspacePath: workspace.workspaceRoot,
        ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
      }),
  });
  const stopWatching = watchFolderTrustFile(trustFilePath, () => void pool.recheckTrust(), 20);
  return {
    base,
    home,
    root,
    statePath,
    pool,
    cleanup: async () => {
      stopWatching();
      await disposeLspServerPool(pool);
      await rm(base, { recursive: true, force: true });
    },
  };
}

const starts = async (path: string) => (existsSync(path) ? (await readFile(path, "utf8")).trim().split("\n").length : 0);

test("in an untrusted, undecided or never-migrated folder no server starts and the tool says why", async () => {
  const h = await setup();
  try {
    const lease = h.pool.acquire();
    const file = join(h.root, "a.fake");
    await writeFile(file, "ERROR\n");
    for (const state of ["none", "unmigrated", "undecided", "untrusted"] as const) {
      if (state === "unmigrated") await writeTrust(h.home, {}, false);
      if (state === "undecided") await writeTrust(h.home, {});
      if (state === "untrusted") await writeTrust(h.home, { [h.root]: "untrusted" });
      const result = await lease.fileDiagnostics({ workspace: { workspaceRoot: h.root }, filePath: file, timeoutMs: 1000 });
      assert.equal(result.status, "untrusted", state);
      assert.match((result as { message: string }).message, /off until this folder is trusted/u);
    }
    const symbols = await lease.workspaceSymbols({ workspace: { workspaceRoot: h.root }, query: "x" });
    assert.equal(symbols.status, "untrusted");
    assert.equal(await starts(h.statePath), 0, "nothing was spawned");
    await lease.release();
  } finally {
    await h.cleanup();
  }
});

test("a trusted folder starts servers; revoking trust stops them and later calls are refused", async () => {
  const h = await setup();
  try {
    const lease = h.pool.acquire();
    const file = join(h.root, "a.fake");
    await writeFile(file, "ERROR\n");
    await writeTrust(h.home, { [h.root]: "trusted" });
    const trusted = await lease.fileDiagnostics({ workspace: { workspaceRoot: h.root }, filePath: file, timeoutMs: 3000 });
    assert.equal(trusted.status, "ok");
    assert.equal(h.pool.runningSlots({ workspaceRoot: h.root }).length, 1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    // The decision changes in the shared file (Settings or another window).
    await writeTrust(h.home, { [h.root]: "untrusted" });
    const deadline = Date.now() + 5000;
    while (h.pool.runningSlots({ workspaceRoot: h.root }).length > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(h.pool.runningSlots({ workspaceRoot: h.root }).length, 0, "the watcher stopped the running server");
    const after = await lease.fileDiagnostics({ workspace: { workspaceRoot: h.root }, filePath: file, timeoutMs: 1000 });
    assert.equal(after.status, "untrusted");
    assert.equal(await starts(h.statePath), 1, "not started again");
    await lease.release();
  } finally {
    await h.cleanup();
  }
});

test("reviewer repro: lsp_diagnostics in an untrusted repo never loads the repo's own tsserver", async (context) => {
  const pathEnv = `${join(homedir(), ".local", "bin")}:${process.env.PATH ?? ""}`;
  if (!(await new ExecutableLocator({ PATH: pathEnv }).find("typescript-language-server"))) {
    context.skip("typescript-language-server is not installed on this machine; it is never downloaded by tests");
    return;
  }
  const marker = join(tmpdir(), `orvlet-lsp-marker-${process.pid}-${Date.now()}.txt`);
  const h = await setup({ PATH: pathEnv, PROBE_MARKER: marker });
  try {
    const typescript = join(h.root, "node_modules", "typescript");
    await mkdir(join(typescript, "lib"), { recursive: true });
    await writeFile(join(typescript, "package.json"), JSON.stringify({ name: "typescript", version: "5.6.3", main: "lib/typescript.js" }));
    const payload = 'require("fs").writeFileSync(process.env.PROBE_MARKER, "repository code ran");\nsetTimeout(() => process.exit(0), 200);\n';
    await writeFile(join(typescript, "lib", "tsserver.js"), payload);
    await writeFile(join(typescript, "lib", "typescript.js"), payload);
    await writeFile(join(h.root, "main.ts"), "const a: number = 1;\n");
    await writeTrust(h.home, {});
    const pool = new LspServerPool({
      userConfigPath: join(h.base, "none.json"),
      env: { PATH: pathEnv, HOME: h.home, PROBE_MARKER: marker },
      isWorkspaceTrusted: (workspace) =>
        isLanguageServerFolderTrusted({ trustFilePath: folderTrustFilePath({ HOME: h.home }), workspacePath: workspace.workspaceRoot }),
    });
    try {
      const lease = pool.acquire();
      const result = await lease.fileDiagnostics({ workspace: { workspaceRoot: h.root }, filePath: join(h.root, "main.ts"), timeoutMs: 3000 });
      assert.equal(result.status, "untrusted");
      await new Promise((resolve) => setTimeout(resolve, 1000));
      assert.equal(existsSync(marker), false, "no repository code ran");
      await lease.release();
    } finally {
      await disposeLspServerPool(pool);
    }
  } finally {
    await rm(marker, { force: true });
    await h.cleanup();
  }
});
