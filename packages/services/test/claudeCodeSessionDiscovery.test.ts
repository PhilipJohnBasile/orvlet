// Run with: pnpm exec tsx --test packages/services/test/claudeCodeSessionDiscovery.test.ts
// Row 1623 second slice (specs/conversation-import-wizard.md): a synthetic on-disk corpus in a
// temp dir — discovery finds exactly the planted files without parsing, staging leaves every
// source byte-identical, malformed input refuses whole, and a second staging imports zero new.
// No real ~/.claude data is read.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  discoverClaudeCodeSessions,
  stageClaudeCodeSessionFiles,
} from "../src/orvlet-agent/claudeCodeSessionDiscovery.ts";

const now = new Date("2026-10-19T00:00:00Z");
const line = (value: unknown) => JSON.stringify(value);
const sessionText = (sessionId: string, text: string) =>
  [
    line({ type: "summary", summary: "ignored", sessionId }),
    line({
      type: "user",
      sessionId,
      cwd: "/work/proj",
      timestamp: "2026-10-01T10:00:00Z",
      message: { role: "user", content: text },
    }),
    line({
      type: "assistant",
      sessionId,
      message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
    }),
    "",
  ].join("\n");

const hashFile = async (path: string) =>
  createHash("sha256").update(await readFile(path)).digest("hex");

async function plantCorpus() {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row1623-"));
  const projects = join(dir, "projects");
  const slugA = join(projects, "-Users-me-alpha");
  const slugB = join(projects, "-Users-me-beta");
  await mkdir(slugA, { recursive: true });
  await mkdir(slugB, { recursive: true });
  const files = {
    goodA: join(slugA, "sess-a.jsonl"),
    goodB: join(slugB, "sess-b.jsonl"),
    malformed: join(slugA, "broken.jsonl"),
    notes: join(slugA, "notes.txt"),
    other: join(slugB, "meta.json"),
  };
  await writeFile(files.goodA, sessionText("sess-a", "Fix the alpha parser"));
  await writeFile(files.goodB, sessionText("sess-b", "Ship the beta build"));
  await writeFile(
    files.malformed,
    `${line({ sessionId: "broken", message: { role: "user", content: "hi" } })}\n{not json\n`,
  );
  await writeFile(files.notes, "not a session");
  await writeFile(files.other, "{}");
  const mtime = new Date("2026-09-01T12:00:00Z");
  await utimes(files.goodA, mtime, mtime);
  return { dir, projects, files };
}

test("discovery finds exactly the planted .jsonl files, stat-only, missing root reported", async () => {
  const { dir, projects, files } = await plantCorpus();
  try {
    const missing = join(dir, "no-such-root");
    const found = await discoverClaudeCodeSessions([projects, missing]);
    assert.deepEqual(found.missingRoots, [missing]);
    // The malformed file is discovered too: discovery never parses content.
    assert.deepEqual(
      found.sessions.map((session) => session.path),
      [files.malformed, files.goodA, files.goodB].sort(),
    );
    const a = found.sessions.find((session) => session.path === files.goodA)!;
    const info = await stat(files.goodA);
    assert.equal(a.sizeBytes, info.size);
    assert.equal(a.mtimeMs, info.mtimeMs);
    assert.equal(a.projectSlug, "-Users-me-alpha");
    assert.equal(a.fileName, "sess-a.jsonl");
    assert.equal(a.root, projects);
    // A root that is itself a session file counts as one discovery.
    const single = await discoverClaudeCodeSessions([files.goodB]);
    assert.deepEqual(
      single.sessions.map((session) => session.path),
      [files.goodB],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("staging plans bundles and leaves every source byte-identical", async () => {
  const { dir, projects, files } = await plantCorpus();
  try {
    const allPaths = Object.values(files);
    const hashesBefore = new Map(
      await Promise.all(allPaths.map(async (path) => [path, await hashFile(path)] as const)),
    );
    const { sessions } = await discoverClaudeCodeSessions([projects]);
    const goodPaths = sessions
      .map((session) => session.path)
      .filter((path) => path !== files.malformed);
    const staged = await stageClaudeCodeSessionFiles(goodPaths, { now });
    assert.equal(staged.plan.toImport.length, 2);
    assert.equal(staged.plan.refused.length, 0);
    assert.deepEqual(
      staged.newDedupeKeys,
      staged.plan.toImport.map((item) => item.dedupeKey),
    );
    for (const entry of staged.files) {
      assert.equal(entry.sourceByteIdentical, true, entry.path);
      assert.equal(entry.sha256Before, entry.sha256After);
      assert.equal(entry.sha256Before, hashesBefore.get(entry.path));
    }
    // Independent check: hash the whole corpus (staged and untouched files) again from disk.
    for (const path of allPaths) assert.equal(await hashFile(path), hashesBefore.get(path), path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a malformed file yields a refusal and zero staged bundles", async () => {
  const { dir, files } = await plantCorpus();
  try {
    const before = await hashFile(files.malformed);
    const staged = await stageClaudeCodeSessionFiles([files.malformed], { now });
    assert.equal(staged.plan.toImport.length, 0);
    assert.equal(staged.newDedupeKeys.length, 0);
    assert.deepEqual(
      staged.plan.refused.map((refusal) => refusal.name),
      [files.malformed],
    );
    assert.equal(staged.files[0]!.sourceByteIdentical, true);
    assert.equal(await hashFile(files.malformed), before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a second staging run yields zero new bundles (dedupe)", async () => {
  const { dir, files } = await plantCorpus();
  try {
    const first = await stageClaudeCodeSessionFiles([files.goodA, files.goodB], { now });
    assert.equal(first.plan.toImport.length, 2);
    const second = await stageClaudeCodeSessionFiles([files.goodA, files.goodB], {
      alreadyImportedKeys: new Set(first.newDedupeKeys),
      now,
    });
    assert.equal(second.plan.toImport.length, 0);
    assert.equal(second.newDedupeKeys.length, 0);
    assert.deepEqual([...second.plan.skippedKeys].sort(), [...first.newDedupeKeys].sort());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an unreadable chosen path is a refusal, other files still stage", async () => {
  const { dir, files } = await plantCorpus();
  try {
    const missing = join(dir, "gone.jsonl");
    const staged = await stageClaudeCodeSessionFiles([missing, files.goodA], { now });
    assert.equal(staged.plan.toImport.length, 1);
    assert.deepEqual(
      staged.plan.refused.map((refusal) => refusal.name),
      [missing],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
