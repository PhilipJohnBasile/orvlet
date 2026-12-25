// Run with: pnpm exec tsx --test packages/services/test/conversationImportSources.row1623.test.ts
// Row 1623 sixth slice (specs/conversation-import-wizard.md, "Codex and legacy ZCode sources"):
// synthetic corpora only (authored here; no real ~/.codex or ~/.zcode data is read) — the strict
// Codex and ZCode planners convert, refuse malformed files whole, and import zero duplicates on
// a second run; discovery finds exactly the documented layouts (rollouts by date, compressed
// rollouts counted, deleted snapshots skipped, $CODEX_HOME honored); and the wizard owner
// stages and applies each source through the injected bundle importer with sources unchanged.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  convertCodexRolloutStrict,
  convertZcodeLegacySnapshotStrict,
  planConversationImport,
} from "@orvlet/shared/conversation-import-sources";
import { parseTaskBundle } from "@orvlet/shared/task-bundle";
import {
  CODEX_SESSION_MATCHER,
  ZCODE_SESSION_MATCHER,
  codexSessionMatcher,
  defaultCodexSessionRoots,
  defaultZcodeLegacySessionRoots,
  discoverSessionFiles,
} from "../src/orvlet-agent/claudeCodeSessionDiscovery.ts";
import { createClaudeCodeSessionImportWizard } from "../src/orvlet-agent/claudeCodeSessionImportWizard.ts";

const NOW = new Date("2026-10-20T00:00:00Z");
const SECRET = `sk-${"synthetic".repeat(3)}`;
const line = (value: unknown) => JSON.stringify(value);

function codexRollout(id: string, userText: string): string {
  return `${[
    line({ timestamp: "2026-10-01T09:00:00Z", type: "session_meta", payload: { id, cwd: "/work/app", originator: "codex_cli_rs" } }),
    line({ timestamp: "2026-10-01T09:00:01Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>\n  <cwd>/work/app</cwd>\n</environment_context>" }] } }),
    line({ timestamp: "2026-10-01T09:00:02Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `${userText} key ${SECRET}` }] } }),
    line({ timestamp: "2026-10-01T09:00:03Z", type: "turn_context", payload: { cwd: "/work/app", model: "synthetic" } }),
    line({ timestamp: "2026-10-01T09:00:04Z", type: "response_item", payload: { type: "reasoning", summary: [] } }),
    line({ timestamp: "2026-10-01T09:00:05Z", type: "response_item", payload: { type: "function_call", name: "shell", arguments: "{\"command\":[\"ls\"]}", call_id: "c1" } }),
    line({ timestamp: "2026-10-01T09:00:06Z", type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "{\"output\":\"a\",\"metadata\":{\"exit_code\":0}}" } }),
    line({ timestamp: "2026-10-01T09:00:07Z", type: "event_msg", payload: { type: "token_count" } }),
    line({ timestamp: "2026-10-01T09:00:08Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Listed the files." }] } }),
    "",
  ].join("\n")}`;
}

function zcodeSnapshot(taskId: string, userText: string): string {
  return JSON.stringify({
    meta: { taskId, title: `Legacy ${taskId}`, workspacePath: "/work/legacy", provider: "glm", model: "glm-x", mode: "build", createdAt: 1, updatedAt: 2 },
    messages: [
      { role: "user", content: `${userText} key ${SECRET}`, timestamp: 1_000 },
      {
        role: "assistant",
        content: "I read the config.",
        thought: "hidden reasoning",
        timestamp: 2_000,
        tools: [{ name: "Read", title: "config.json", result: "body" }],
      },
    ],
  });
}

const sha = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");

test("strict Codex rollouts convert with identity, redaction and omission counts; malformed files refuse whole", () => {
  const converted = convertCodexRolloutStrict({ name: "rollout.jsonl", text: codexRollout("thread-1", "Add a health check") }, NOW);
  assert.equal(converted.sessionId, "thread-1");
  assert.match(converted.dedupeKey, /^codex:thread-1:[0-9a-f]{16}$/u);
  assert.equal(converted.bundle.source.kind, "codex");
  assert.ok(parseTaskBundle(JSON.parse(JSON.stringify(converted.bundle))).ok);
  const kinds = converted.bundle.entries.map((entry) => entry.kind);
  assert.deepEqual(kinds, ["user", "tool", "assistant"], "injected context left out, tool inert");
  assert.ok(converted.bundle.redaction.count > 0, "the synthetic secret was redacted");
  assert.ok(!JSON.stringify(converted.bundle).includes(SECRET));
  assert.ok(converted.warnings.some((warning) => warning.startsWith("Reasoning omitted")));
  assert.ok(converted.warnings.some((warning) => warning.startsWith("Tool results omitted")));

  const broken = `${codexRollout("thread-2", "x")}{not json\n`;
  assert.throws(() => convertCodexRolloutStrict({ name: "b.jsonl", text: broken }), /not valid JSON; the whole session was refused/u);
  const noMeta = codexRollout("thread-3", "x").split("\n").slice(1).join("\n");
  assert.throws(() => convertCodexRolloutStrict({ name: "c.jsonl", text: noMeta }), /no session identity/u);
  assert.throws(() => convertCodexRolloutStrict({ name: "d.jsonl", text: "[1]\n" }), /not a JSON object/u);
});

test("strict legacy ZCode snapshots convert; unknown shapes refuse whole; settings are not carried", () => {
  const converted = convertZcodeLegacySnapshotStrict({ name: "/x/abc123/task-1.json", text: zcodeSnapshot("task-1", "Fix the loader") }, NOW);
  assert.equal(converted.sessionId, "task-1");
  assert.match(converted.dedupeKey, /^zcode:task-1:[0-9a-f]{16}$/u);
  assert.equal(converted.bundle.source.kind, "zcode");
  assert.equal(converted.bundle.title, "Legacy task-1");
  assert.ok(parseTaskBundle(JSON.parse(JSON.stringify(converted.bundle))).ok);
  assert.deepEqual(converted.bundle.entries.map((entry) => entry.kind), ["user", "assistant", "tool"]);
  assert.equal(converted.bundle.settings, undefined, "no model, provider or mode comes from the file");
  assert.ok(converted.bundle.redaction.count > 0);
  assert.ok(converted.warnings.some((warning) => warning.startsWith("Reasoning omitted")));
  assert.ok(converted.warnings.some((warning) => warning.startsWith("Model, provider and mode settings not carried")));

  // File-name identity fallback, as the upstream restore tooling does.
  const unnamed = JSON.stringify({ meta: {}, messages: [{ role: "user", content: "hi" }] });
  assert.equal(convertZcodeLegacySnapshotStrict({ name: "/x/h/task-9.json", text: unnamed }).sessionId, "task-9");
  assert.throws(() => convertZcodeLegacySnapshotStrict({ name: "/x/h/t.json", text: "{nope" }), /not valid JSON/u);
  assert.throws(
    () => convertZcodeLegacySnapshotStrict({ name: "/x/h/t.json", text: JSON.stringify({ messages: [] }) }),
    /not a ZCode task snapshot/u,
  );
  assert.throws(
    () =>
      convertZcodeLegacySnapshotStrict({
        name: "/x/h/t.json",
        text: JSON.stringify({ meta: { taskId: "t" }, messages: [{ role: "system", content: "x" }] }),
      }),
    /unsupported role/u,
  );
  assert.throws(
    () =>
      convertZcodeLegacySnapshotStrict({
        name: "/x/h/t.json",
        text: JSON.stringify({ meta: { taskId: "t" }, messages: [{ role: "user", content: { rich: true } }] }),
      }),
    /unsupported content layout/u,
  );
});

test("re-planning either source with the first run's keys yields zero new bundles", () => {
  for (const [kind, file] of [
    ["codex", { name: "r.jsonl", text: codexRollout("thread-1", "a") }],
    ["zcode", { name: "/h/t.json", text: zcodeSnapshot("task-1", "a") }],
  ] as const) {
    const first = planConversationImport(kind, [file, file], new Set(), NOW);
    assert.equal(first.toImport.length, 1, `${kind}: duplicate in one batch imported once`);
    assert.equal(first.skippedKeys.length, 1);
    const again = planConversationImport(kind, [file], new Set([first.toImport[0]!.dedupeKey]), NOW);
    assert.equal(again.toImport.length, 0, `${kind}: second run imports nothing`);
    assert.deepEqual(again.skippedKeys, [first.toImport[0]!.dedupeKey]);
  }
});

async function plantHome() {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row1623-sources-"));
  const day = join(home, ".codex", "sessions", "2026", "10", "01");
  const archived = join(home, ".codex", "archived_sessions");
  const zcodeDir = join(home, ".zcode", "v2", "sessions", "a1b2c3d4e5f6");
  for (const dir of [day, archived, zcodeDir]) await mkdir(dir, { recursive: true });
  const files = {
    rollout: join(day, "rollout-2026-10-01T09-00-00-thread-1.jsonl"),
    brokenRollout: join(day, "rollout-2026-10-01T10-00-00-thread-2.jsonl"),
    archivedRollout: join(archived, "rollout-2026-09-01T09-00-00-thread-3.jsonl"),
    compressed: join(day, "rollout-2026-10-01T11-00-00-thread-4.jsonl.zst"),
    codexOther: join(day, "notes.jsonl"),
    snapshot: join(zcodeDir, "task-1.json"),
    brokenSnapshot: join(zcodeDir, "task-2.json"),
    deleted: join(zcodeDir, "task-3.deleted.json"),
  };
  await writeFile(files.rollout, codexRollout("thread-1", "Add a health check"));
  await writeFile(files.brokenRollout, `${codexRollout("thread-2", "x")}{not json\n`);
  await writeFile(files.archivedRollout, codexRollout("thread-3", "Old work"));
  await writeFile(files.compressed, "compressed bytes");
  await writeFile(files.codexOther, "{}\n");
  await writeFile(files.snapshot, zcodeSnapshot("task-1", "Fix the loader"));
  await writeFile(files.brokenSnapshot, "{nope");
  await writeFile(files.deleted, zcodeSnapshot("task-3", "deleted"));
  return { home, files };
}

test("discovery follows the documented Codex and ZCode layouts without opening files", async () => {
  const { home, files } = await plantHome();
  assert.deepEqual(defaultCodexSessionRoots(home, {}), [join(home, ".codex", "sessions"), join(home, ".codex", "archived_sessions")]);
  assert.deepEqual(defaultCodexSessionRoots(home, { CODEX_HOME: "/custom/codex" }), ["/custom/codex/sessions", "/custom/codex/archived_sessions"]);
  assert.deepEqual(defaultCodexSessionRoots(home, { CODEX_HOME: "relative" })[0], join(home, ".codex", "sessions"));
  assert.deepEqual(defaultZcodeLegacySessionRoots(home), [join(home, ".zcode", "v2", "sessions"), join(home, ".zcode-bak", "v2", "sessions")]);

  // Without a zstd decoder the compressed rollout is counted, not listed (seventh slice: with
  // Node's decoder it is listed and decompressed in memory at staging).
  const codex = await discoverSessionFiles(defaultCodexSessionRoots(home, {}), codexSessionMatcher(false));
  assert.deepEqual(codex.sessions.map((session) => session.path).sort(), [files.archivedRollout, files.brokenRollout, files.rollout].sort());
  assert.equal(codex.unsupportedFiles, 1, "the compressed rollout is counted, not listed");
  const decoding = await discoverSessionFiles(defaultCodexSessionRoots(home, {}), CODEX_SESSION_MATCHER);
  assert.equal(decoding.sessions.length, 4, "with the runtime's zstd decoder the .jsonl.zst rollout is listed");
  assert.equal(decoding.unsupportedFiles, 0);
  assert.deepEqual(codex.missingRoots, []);

  const zcode = await discoverSessionFiles(defaultZcodeLegacySessionRoots(home), ZCODE_SESSION_MATCHER);
  assert.deepEqual(zcode.sessions.map((session) => session.path).sort(), [files.brokenSnapshot, files.snapshot].sort());
  assert.equal(zcode.sessions[0]?.projectSlug, "a1b2c3d4e5f6", "the workspace-hash folder is the project label");
  assert.deepEqual(zcode.missingRoots, [join(home, ".zcode-bak", "v2", "sessions")]);
});

test("the wizard owner stages and applies Codex and ZCode sources; reruns import nothing; sources unchanged", async () => {
  const { home, files } = await plantHome();
  const before = Object.fromEntries(await Promise.all(Object.entries(files).map(async ([key, path]) => [key, await sha(path)])));
  const imported: { kind: string; title: string }[] = [];
  const lease = {};
  const wizard = createClaudeCodeSessionImportWizard({
    importBundle: async (params, onCreated) => {
      const taskId = `task-${imported.length + 1}`;
      imported.push({ kind: params.bundle.source.kind, title: params.bundle.title });
      onCreated(taskId);
      return { taskId } as never;
    },
    admission: async () => lease,
    // Never the real ~/.claude: the Claude root is the (absent) one under the synthetic home.
    roots: [join(home, ".claude", "projects")],
    sourceRoots: { codex: defaultCodexSessionRoots(home, {}), zcode: defaultZcodeLegacySessionRoots(home) },
    now: () => NOW.getTime(),
  });
  const target = { workspacePath: "/work/target" };
  try {
    for (const [importSource, expected] of [
      // The planted .jsonl.zst is not a zstd stream: listed, then refused whole at staging.
      ["codex", { listed: 4, ready: 2, refused: 2 }],
      ["zcode", { listed: 2, ready: 1, refused: 1 }],
    ] as const) {
      const found = await wizard.discover({ ...target, source: importSource });
      assert.equal(found.source, importSource);
      assert.equal(found.sessions.length, expected.listed);
      if (importSource === "codex") assert.equal(found.unsupportedFiles, undefined);
      const preview = await wizard.stage({ ...target, source: importSource, paths: found.sessions.map((session) => session.path) });
      assert.equal(preview.source, importSource);
      assert.equal(preview.bundlesReady, expected.ready);
      assert.equal(preview.files.filter((file) => file.refusal).length, expected.refused);
      assert.ok(preview.files.every((file) => file.sourceByteIdentical));
      const keys = preview.files.flatMap((file) => (file.dedupeKey && file.bundleCount ? [file.dedupeKey] : []));
      const applied = await wizard.apply({ ...target, token: preview.token, dedupeKeys: keys });
      assert.equal(applied.results.filter((result) => result.taskId).length, expected.ready);
      wizard.release({ ...target, token: preview.token });

      const again = await wizard.stage({ ...target, source: importSource, paths: found.sessions.map((session) => session.path) });
      assert.equal(again.bundlesReady, 0, `${importSource}: a second run imports zero duplicates`);
      assert.equal(again.files.filter((file) => file.skipped).length, expected.ready);
      wizard.release({ ...target, token: again.token });
    }
    assert.deepEqual(imported.map((entry) => entry.kind), ["codex", "codex", "zcode"]);
    assert.ok(imported.every((entry) => !entry.title.includes(SECRET)));
    // The default source stays Claude Code: no Codex/ZCode file is listed without asking.
    const claude = await wizard.discover(target);
    assert.equal(claude.source, undefined);
  } finally {
    wizard.dispose();
  }
  const after = Object.fromEntries(await Promise.all(Object.entries(files).map(async ([key, path]) => [key, await sha(path)])));
  assert.deepEqual(after, before, "every planted source is byte-identical");
});
