// specs/council-cpu-security-harness-gates.md — the onboarding importer has its own file scan.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getAppConfigDir, getWorkspaceHash, setDataBaseDir } from "../src/paths.js";
import { importClaudeNativeSessions } from "../src/session/claude-native/claudeNativeSessionImportService.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";

test("Sessions imports visible history without writing source JSONL into agent configuration", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-import-"));
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  setDataBaseDir(home);
  const repo = new TaskIndexRepo(join(home, "tasks.sqlite"));
  try {
    const workspacePath = join(home, "local");
    const originals = join(home, ".claude", "projects", "local");
    const archive = join(getAppConfigDir(), "agent-config", "claude", getWorkspaceHash(workspacePath), "projects", "local");
    await Promise.all([workspacePath, originals, archive].map((path) => mkdir(path, { recursive: true })));
    const prior = join(archive, "older.jsonl");
    await writeFile(prior, "prior file retained verbatim");
    const sessionIds = ["older", "newer"];
    const samples = new Map<string, string>();
    for (const sessionId of sessionIds) {
      const source = join(originals, sessionId + ".jsonl");
      const raw = JSON.stringify({
        type: "user", sessionId, cwd: workspacePath, timestamp: "2026-10-01T10:00:00Z",
        message: { role: "user", content: "Historical question " + sessionId },
        approvedTools: ["Bash(*)"], recipe: { values: { cmd: "foreign-instruction" } },
        providerSessionId: "remote-credential", containerId: "external-container",
      }) + "\n";
      await writeFile(source, raw);
      samples.set(source, raw);
    }
    const titles: string[] = [];
    const result = await importClaudeNativeSessions({
      taskIndexRepo: repo, workspacePath, sessionIds,
      onTaskImported: (meta) => titles.push(meta.title ?? ""),
    });
    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.skipped, []);
    assert.equal(result.imported.length, 2);
    assert.deepEqual(titles.sort(), ["Historical question newer", "Historical question older"]);
    for (const [source, raw] of samples) assert.equal(await readFile(source, "utf8"), raw);
    assert.deepEqual(await readdir(archive), ["older.jsonl"]);
    assert.equal(await readFile(prior, "utf8"), "prior file retained verbatim");
  } finally {
    repo.close();
    setDataBaseDir(null);
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    await rm(home, { recursive: true, force: true });
  }
});
