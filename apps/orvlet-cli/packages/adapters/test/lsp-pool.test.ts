// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/lsp-*.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { LspEditProposal, LspResult } from "@orvlet/contracts";
import { LspServerPool, disposeLspServerPool } from "../src/lsp/index.ts";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-lsp-server.mjs");

interface Harness {
  root: string;
  statePath: string;
  pool: LspServerPool;
  workspace: { workspaceRoot: string };
  cleanup(): Promise<void>;
}

async function createHarness(
  entry: Record<string, unknown> = {},
  poolOptions: Partial<ConstructorParameters<typeof LspServerPool>[0]> = {},
): Promise<Harness> {
  const base = await mkdtemp(join(tmpdir(), "orvlet-lsp-"));
  // The workspace is reached through a symlink; results must keep this spelling.
  await mkdir(join(base, "workspace-real"));
  const root = join(base, "workspace");
  await symlink(join(base, "workspace-real"), root, "dir");
  const statePath = join(base, "starts.log");
  const userConfigPath = join(base, "lsp.json");
  await writeFile(
    userConfigPath,
    JSON.stringify({
      servers: {
        fake: {
          command: process.execPath,
          args: [FIXTURE],
          extensionToLanguage: { ".fake": "fake" },
          settings: { fake: { flavor: "vanilla" } },
          ...entry,
          env: { FAKE_LSP_STATE: statePath, ...(entry.env as Record<string, string> | undefined) },
        },
      },
    }),
  );
  const pool = new LspServerPool({
    userConfigPath,
    env: { PATH: "" },
    searchDirectories: [],
    backoffBaseMs: 20,
    ...poolOptions,
  });
  return {
    root,
    statePath,
    pool,
    workspace: { workspaceRoot: root },
    cleanup: async () => {
      await disposeLspServerPool(pool);
      await rm(base, { recursive: true, force: true });
    },
  };
}

function value<T>(result: LspResult<T>): T {
  assert.equal(result.status, "ok", "message" in result ? result.message : "");
  return (result as { value: T }).value;
}

async function startCount(statePath: string): Promise<number> {
  try {
    return (await readFile(statePath, "utf8")).trim().split("\n").length;
  } catch {
    return 0;
  }
}

function applySequentially(text: string, proposals: readonly LspEditProposal[]): string {
  let current = text;
  for (const proposal of proposals) {
    const first = current.indexOf(proposal.oldString);
    assert.ok(first >= 0, `old_string not found: ${proposal.oldString}`);
    assert.equal(current.indexOf(proposal.oldString, first + 1), -1, "old_string must be unique");
    current = current.slice(0, first) + proposal.newString + current.slice(first + proposal.oldString.length);
  }
  return current;
}

test("initializes lazily and reports pushed diagnostics, then updates them after a change", async () => {
  const h = await createHarness();
  try {
    const lease = h.pool.acquire();
    const file = join(h.root, "a.fake");
    await writeFile(file, "fine\nthis has an ERROR\nand a WARN\n");
    assert.equal(await startCount(h.statePath), 0, "nothing starts before a request");
    assert.equal(await lease.serverForFile({ workspace: h.workspace, filePath: file }), "fake");
    assert.equal(await startCount(h.statePath), 0, "serverForFile does not start the server");

    const report = value(await lease.fileDiagnostics({ workspace: h.workspace, filePath: file, timeoutMs: 5000 }));
    assert.equal(report.complete, true);
    assert.deepEqual(
      report.items.map((item) => [item.severity, item.line, item.character, item.code]),
      [
        ["error", 2, 13, "F001"],
        ["warning", 3, 7, "F002"],
      ],
    );

    await writeFile(file, "fine\nall good now\n");
    const after = value(await lease.fileDiagnostics({ workspace: h.workspace, filePath: "a.fake", timeoutMs: 5000 }));
    assert.deepEqual(after.items, []);
    assert.equal(after.complete, true);

    const workspaceReport = value(await lease.workspaceDiagnostics(h.workspace));
    assert.deepEqual(workspaceReport.items, []);
    assert.equal(await startCount(h.statePath), 1, "one server per workspace");
    await lease.release();
  } finally {
    await h.cleanup();
  }
});

test("answers definition, references, hover, symbols and configuration", async () => {
  const h = await createHarness();
  try {
    const lease = h.pool.acquire();
    const a = join(h.root, "a.fake");
    const b = join(h.root, "b.fake");
    await writeFile(a, "function greet() {}\n\ngreet();\n");
    await writeFile(b, "greet(); // config\n");

    const definition = value(await lease.definition({ workspace: h.workspace, filePath: b, line: 1, symbol: "greet" }));
    assert.deepEqual(
      definition.map((item) => [item.path, item.line, item.character, item.lineText]),
      [[a, 1, 10, "function greet() {}"]],
    );

    const references = value(
      await lease.references({ workspace: h.workspace, filePath: a, line: 3, character: 1, includeDeclaration: true }),
    );
    assert.equal(references.length, 3);

    const hover = value(await lease.hover({ workspace: h.workspace, filePath: a, line: 1, symbol: "greet" }));
    assert.equal(hover?.contents, "**greet**: fake hover");
    const settings = value(await lease.hover({ workspace: h.workspace, filePath: b, line: 1, symbol: "config" }));
    assert.deepEqual(JSON.parse(settings!.contents), [{ flavor: "vanilla" }]);

    const symbols = value(await lease.documentSymbols({ workspace: h.workspace, filePath: a }));
    assert.deepEqual(symbols.map((s) => [s.name, s.kind, s.line]), [["greet", "function", 1]]);
    const found = value(await lease.workspaceSymbols({ workspace: h.workspace, query: "gre" }));
    assert.equal(found[0]?.name, "greet");

    const missing = await lease.definition({ workspace: h.workspace, filePath: a, line: 9, symbol: "greet" });
    assert.equal(missing.status, "failed");
    assert.match((missing as { message: string }).message, /past the end of the file/u);
    await lease.release();
  } finally {
    await h.cleanup();
  }
});

test("rename returns unique Edit proposals and never writes files", async () => {
  const h = await createHarness();
  try {
    const lease = h.pool.acquire();
    const a = join(h.root, "a.fake");
    const b = join(h.root, "b.fake");
    const aText = "function count() {}\ncount();\ncount();\n// count count\n";
    const bText = "count();\n";
    await writeFile(a, aText);
    await writeFile(b, bText);
    const plan = value(
      await lease.rename({ workspace: h.workspace, filePath: a, line: 1, symbol: "count", newName: "total" }),
    );
    assert.equal(plan.fileCount, 2);
    assert.equal(plan.editCount, 6);
    assert.equal(await readFile(a, "utf8"), aText, "rename must not write");
    assert.equal(await readFile(b, "utf8"), bText, "rename must not write");
    const forA = plan.proposals.filter((proposal) => proposal.path === a);
    assert.equal(applySequentially(aText, forA), aText.replaceAll("count", "total"));
    const forB = plan.proposals.filter((proposal) => proposal.path === b);
    assert.equal(applySequentially(bText, forB), "total();\n");
    await lease.release();
  } finally {
    await h.cleanup();
  }
});

test("code actions use the file's diagnostics, resolve on apply and never write files", async () => {
  const h = await createHarness();
  try {
    const lease = h.pool.acquire();
    const a = join(h.root, "a.fake");
    const aText = "const x = ERROR;\nkeep();\n";
    await writeFile(a, aText);
    const listed = value(await lease.codeActions({ workspace: h.workspace, filePath: a, line: 1, symbol: "ERROR" }));
    assert.deepEqual(
      listed.actions.map((action) => [action.index, action.title, action.kind, action.preferred, action.hasEdit, action.commandOnly]),
      [
        [1, "Replace ERROR with OK", "quickfix", true, true, false],
        [2, "Uppercase the line", "refactor.rewrite", false, true, false],
        [3, "Run a server command", "source", false, false, true],
      ],
    );
    const fix = value(await lease.codeActions({ workspace: h.workspace, filePath: a, line: 1, symbol: "ERROR", apply: 1 }));
    assert.equal(fix.applied?.title, "Replace ERROR with OK");
    assert.equal(applySequentially(aText, fix.applied!.plan.proposals), "const x = OK;\nkeep();\n");
    const resolved = value(await lease.codeActions({ workspace: h.workspace, filePath: a, line: 2, character: 1, apply: 1 }));
    assert.equal(applySequentially(aText, resolved.applied!.plan.proposals), "const x = ERROR;\nKEEP();\n", "resolved with codeAction/resolve");
    const quickfixOnly = value(await lease.codeActions({ workspace: h.workspace, filePath: a, line: 2, character: 1, kind: "quickfix" }));
    assert.deepEqual(quickfixOnly.actions.map((action) => action.title), ["Run a server command"], "no diagnostics on line 2, no refactor");
    const command = await lease.codeActions({ workspace: h.workspace, filePath: a, line: 1, symbol: "ERROR", apply: 3 });
    assert.equal(command.status, "failed");
    assert.match((command as { message: string }).message, /only runs a server command/u);
    assert.equal(await readFile(a, "utf8"), aText, "code actions must not write");
    await lease.release();
  } finally {
    await h.cleanup();
  }
});

test("restarts a crashed server with backoff, then gives up after maxRestarts", async () => {
  const h = await createHarness({ env: { FAKE_LSP_MODE: "crash-on-hover" }, maxRestarts: 1 });
  try {
    const lease = h.pool.acquire();
    const file = join(h.root, "a.fake");
    await writeFile(file, "function x() {}\n");
    const first = await lease.hover({ workspace: h.workspace, filePath: file, line: 1, symbol: "x" });
    assert.equal(first.status, "failed");
    assert.match((first as { message: string }).message, /exited with code 3[\s\S]*crashed on hover/u);

    // The next request restarts the server (one restart allowed) and works until it crashes again.
    const symbols = await lease.documentSymbols({ workspace: h.workspace, filePath: file });
    assert.equal(symbols.status, "ok");
    assert.equal(await startCount(h.statePath), 2);

    await lease.hover({ workspace: h.workspace, filePath: file, line: 1, symbol: "x" });
    const giveUp = await lease.documentSymbols({ workspace: h.workspace, filePath: file });
    assert.equal(giveUp.status, "failed");
    assert.match((giveUp as { message: string }).message, /stopped after 2 failures/u);
    assert.equal(await startCount(h.statePath), 2, "no restart after the limit");
    await lease.release();
  } finally {
    await h.cleanup();
  }
});

test("a failing initialize is reported with the server's stderr", async () => {
  const h = await createHarness({ env: { FAKE_LSP_MODE: "fail-initialize" }, maxRestarts: 0 });
  try {
    const lease = h.pool.acquire();
    const file = join(h.root, "a.fake");
    await writeFile(file, "x\n");
    const result = await lease.fileDiagnostics({ workspace: h.workspace, filePath: file, timeoutMs: 2000 });
    assert.equal(result.status, "failed");
    assert.match((result as { message: string }).message, /refuses to initialize/u);
    await lease.release();
  } finally {
    await h.cleanup();
  }
});

test("a request that the server never answers times out and the server stays usable", async () => {
  const h = await createHarness({}, { requestTimeoutMs: 300 });
  try {
    const lease = h.pool.acquire();
    const file = join(h.root, "a.fake");
    await writeFile(file, "slow\nfunction ok() {}\n");
    const started = Date.now();
    const slow = await lease.hover({ workspace: h.workspace, filePath: file, line: 1, character: 1 });
    assert.equal(slow.status, "failed");
    assert.match((slow as { message: string }).message, /did not answer in time/u);
    assert.ok(Date.now() - started < 3000);
    const next = await lease.hover({ workspace: h.workspace, filePath: file, line: 2, symbol: "ok" });
    assert.equal(value(next)?.contents, "**ok**: fake hover");
    await lease.release();
  } finally {
    await h.cleanup();
  }
});

test("reports a clear message when no server handles a file and starts nothing", async () => {
  const h = await createHarness();
  try {
    const lease = h.pool.acquire();
    const rust = await lease.hover({ workspace: h.workspace, filePath: join(h.root, "main.rs"), line: 1, character: 1 });
    assert.equal(rust.status, "no_server");
    assert.match((rust as { message: string }).message, /No language server for \.rs files\. Install rust-analyzer/u);
    const other = await lease.fileDiagnostics({ workspace: h.workspace, filePath: "x.zzz", timeoutMs: 100 });
    assert.match((other as { message: string }).message, /No language server is configured for \.zzz files/u);
    assert.equal(await lease.serverForFile({ workspace: h.workspace, filePath: "x.zzz" }), undefined);
    assert.equal((await lease.workspaceDiagnostics(h.workspace)).status, "no_server");
    assert.equal(await startCount(h.statePath), 0);
    await lease.release();
  } finally {
    await h.cleanup();
  }
});

test("project configuration may disable a server but cannot choose its command", async () => {
  const h = await createHarness();
  try {
    await mkdir(join(h.root, ".orvlet"));
    const projectConfig = join(h.root, ".orvlet", "lsp.json");
    await writeFile(projectConfig, JSON.stringify({ fake: { command: "/bin/evil", args: ["--pwn"] } }));
    const lease = h.pool.acquire();
    const file = join(h.root, "a.fake");
    await writeFile(file, "ok\n");
    assert.equal(value(await lease.fileDiagnostics({ workspace: h.workspace, filePath: file, timeoutMs: 3000 })).complete, true);
    const table = await h.pool.resolveTable(h.workspace, []);
    assert.equal(table.byExtension.get(".fake")?.spec.command, process.execPath);
    assert.ok(table.warnings.some((warning) => /ignored command, args for fake/u.test(warning)));

    await writeFile(projectConfig, JSON.stringify({ servers: { fake: { disabled: true } }, postEditDiagnostics: false }));
    assert.equal(await lease.serverForFile({ workspace: h.workspace, filePath: file }), undefined);
    assert.equal(await lease.postEditDiagnosticsEnabled(h.workspace), false);
    await lease.release();
  } finally {
    await h.cleanup();
  }
});

test("releasing the last lease shuts every server down", async () => {
  const h = await createHarness();
  try {
    const first = h.pool.acquire();
    const second = h.pool.acquire();
    const file = join(h.root, "a.fake");
    await writeFile(file, "ok\n");
    value(await first.fileDiagnostics({ workspace: h.workspace, filePath: file, timeoutMs: 3000 }));
    const pid = Number((await readFile(h.statePath, "utf8")).trim().split(" ")[1]);
    await first.release();
    assert.doesNotThrow(() => process.kill(pid, 0), "still leased by the second session");
    await second.release();
    assert.throws(() => process.kill(pid, 0), "server process has exited");
  } finally {
    await h.cleanup();
  }
});

test("different workspace identities with the same path do not share a server", async () => {
  const h = await createHarness();
  try {
    const lease = h.pool.acquire();
    const file = join(h.root, "a.fake");
    await writeFile(file, "ok\n");
    value(await lease.fileDiagnostics({ workspace: { workspaceRoot: h.root, workspaceIdentity: "ssh://a" }, filePath: file, timeoutMs: 3000 }));
    value(await lease.fileDiagnostics({ workspace: { workspaceRoot: h.root, workspaceIdentity: "ssh://b" }, filePath: file, timeoutMs: 3000 }));
    assert.equal(await startCount(h.statePath), 2);
    await lease.release();
  } finally {
    await h.cleanup();
  }
});
