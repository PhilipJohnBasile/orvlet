// specs/support-bundle-row-1022.md. Run:
// pnpm exec tsx --test tests/support-bundle-row-1022.test.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { supportBundleManifestSchema } from "../packages/shared/src/support-bundle.js";
import type { AppUsageSnapshot } from "../packages/shared/src/usage-stats.js";
import {
  PRIVATE_TEXT_PLACEHOLDER,
  SUPPORT_BUNDLE_MAX_FILES,
  buildSupportBundle,
  saveSupportBundle,
} from "../packages/desktop/src/main/supportBundle.js";
import { SupportBundleSession } from "../packages/desktop/src/main/supportBundleSession.js";

const SECRET = "sk-proj-SENTINELSECRET0123456789abcdef";
const PRIVATE = "PRIVATE-SENTINEL-my-medical-question";
const CLIENT = "AcmeClientSentinel";

const usage: AppUsageSnapshot = {
  range: "30d",
  generatedAt: Date.UTC(2026, 9, 11),
  timeZone: "UTC",
  source: "agent-db",
  summary: {
    totalTokens: 1200, inputTokens: 800, outputTokens: 400, reasoningTokens: 0, cacheCreationTokens: 0,
    cacheReadTokens: 0, cacheHitRate: 0, totalSessions: 3, totalTurns: 9, toolCallCount: 4, toolErrorRate: 0.25,
    modelErrorRate: 0, avgTimeToFirstTokenMs: 120, avgTurnDurationMs: 900, activeDays: 2, currentStreakDays: 1,
    longestSessionMs: 1000, longestStreakDays: 2, peakDayTokens: 700, favoriteModel: null,
  },
  heatmap: { startDate: null, endDate: null, maxTokens: 0, weeks: [] },
  dailyModelUsage: [],
  models: [{ modelId: "fixture-model", totalTokens: 1200, inputTokens: 800, outputTokens: 400, requestCount: 9, share: 1 }],
  projects: [{ directory: `/Users/someone/${CLIENT}`, sessionCount: 3, totalTokens: 1200, costUsd: null, unpricedTokens: 0 }],
  tools: [{ toolName: "Bash", callCount: 4, errorCount: 1, errorRate: 0.25, avgDurationMs: 50 }],
  topTasks: [{ sessionId: "s1", title: PRIVATE, directory: "/x", totalTokens: 1, requestCount: 1, costUsd: null, unpricedTokens: 0, lastActiveAt: 1 }],
};

test("the builder redacts secrets, private JSON text, exclusion words and the home folder", () => {
  const bundle = buildSupportBundle({
    sections: ["logs", "exports"],
    homeDir: "/Users/alice",
    hostName: "Alices-MacBook-Pro.local",
    excludeTerms: [CLIENT.toLowerCase(), "ab"],
    about: `Orvlet 1.0\napiKey=${SECRET}\nHostname: Alices-MacBook-Pro.local`,
    description: `It broke for ${CLIENT} at /Users/alice/work`,
    sources: [
      { section: "logs", name: "../../etc/main.log", text: `x {"apiKey":"abc123"} Bearer tok_123456 {"prompt":"${PRIVATE}"} path /Users/alice/proj` },
      { section: "logs", name: "agent.log", text: `host Alices-MacBook-Pro and Alices-MacBook-Pro.local escaped {\\"content\\":\\"${PRIVATE}\\",\\"toolName\\":\\"Bash\\"} ${CLIENT}` },
      { section: "diagnostics", name: "not-selected.txt", text: "ignored" },
      { section: "exports", name: "big.json", text: "a".repeat(2 * 1024 * 1024 + 1) },
    ],
  });
  assert.equal(bundle.manifest.submitted, false);
  assert.deepEqual(bundle.files.map((file) => file.name), ["logs/etc_main.log", "logs/agent.log"]);
  const everything = [JSON.stringify(bundle.manifest), bundle.issueDraft, ...bundle.files.map((file) => file.text)].join("\n");
  assert.doesNotMatch(bundle.manifest.about, /Hostname/u);
  assert.match(bundle.files[1]!.text, /host \[this Mac\] and \[this Mac\] escaped/u);
  for (const sentinel of [SECRET, PRIVATE, CLIENT, "abc123", "tok_123456", "/Users/alice", "Alices-MacBook"]) {
    assert.equal(everything.includes(sentinel), false, sentinel);
  }
  assert.ok(bundle.files[0]!.text.includes(`"prompt":"${PRIVATE_TEXT_PLACEHOLDER}"`));
  assert.match(bundle.files[1]!.text, /\\"toolName\\":\\"Bash\\"/u, "tool names stay");
  assert.match(bundle.files[0]!.text, /path ~\/proj/u);
  assert.ok(bundle.manifest.files[0]!.redactions >= 4);
  assert.equal(bundle.manifest.excludeTermCount, 2);
  assert.ok(bundle.manifest.skipped.some((s) => s.name === "exports/big.json" && /2 MiB/u.test(s.reason)));
  assert.deepEqual(
    bundle.manifest.sections.map((s) => [s.id, s.selected, s.included]),
    [["diagnostics", false, 0], ["logs", true, 2], ["analytics", false, 0], ["exports", true, 0]],
  );
  assert.match(bundle.issueDraft, /It broke for \[excluded\] at ~\/work/u);
  assert.equal(supportBundleManifestSchema.safeParse(bundle.manifest).success, true);
});

test("the builder bounds the file count and honors files the user left out", () => {
  const bundle = buildSupportBundle({
    sections: ["logs"],
    homeDir: "/h",
    about: "",
    excludedFiles: ["logs/f1.log"],
    sources: Array.from({ length: SUPPORT_BUNDLE_MAX_FILES + 2 }, (_v, i) => ({ section: "logs" as const, name: `f${i}.log`, text: "ok" })),
  });
  assert.equal(bundle.files.length, SUPPORT_BUNDLE_MAX_FILES);
  assert.deepEqual(bundle.manifest.excludedByUser, [{ name: "logs/f1.log", section: "logs" }]);
  assert.equal(bundle.files.some((file) => file.name === "logs/f1.log"), false);
  assert.equal(bundle.manifest.skipped.filter((s) => /more than 64/u.test(s.reason)).length, 1);
});

test("saving refuses a non-empty folder and never overwrites", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-bundle-1022-"));
  try {
    const bundle = buildSupportBundle({ sections: ["logs"], homeDir: "/h", about: "About", sources: [{ section: "logs", name: "a.log", text: "token=zzz\nline" }] });
    const dir = join(root, "out");
    await saveSupportBundle(dir, bundle);
    assert.deepEqual((await readdir(dir)).sort(), ["files", "issue-draft.md", "manifest.json"]);
    assert.ok(!(await readFile(join(dir, "files", "logs", "a.log"), "utf8")).includes("zzz"));
    await assert.rejects(saveSupportBundle(dir, bundle), /new or empty/u);
    const occupied = join(root, "occupied");
    await mkdir(occupied);
    await writeFile(join(occupied, "keep.txt"), "mine");
    await assert.rejects(saveSupportBundle(occupied, bundle));
    assert.equal(await readFile(join(occupied, "keep.txt"), "utf8"), "mine");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(path)));
    else out.push(path);
  }
  return out;
}

test("a session previews the selected sources, saves exactly that preview offline and reopens the draft without submitting", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-bundle-1022-session-"));
  const connects: unknown[] = [];
  const originalConnect = net.Socket.prototype.connect;
  const originalFetch = globalThis.fetch;
  net.Socket.prototype.connect = function (...args: unknown[]) {
    connects.push(args);
    throw new Error("no network in this test");
  } as never;
  globalThis.fetch = (async (...args: unknown[]) => {
    connects.push(args);
    throw new Error("no network in this test");
  }) as typeof fetch;
  try {
    const home = join(root, "home");
    const mainLogs = join(home, "Library", "Logs", "Orvlet");
    const agentLogs = join(home, ".orvlet", "cli", "log");
    const rollout = join(home, ".orvlet", "cli", "rollout");
    for (const dir of [mainLogs, agentLogs, rollout]) await mkdir(dir, { recursive: true });
    await writeFile(join(mainLogs, "2026-10-11.log"), `[info] start\n[info] provider apiKey=${SECRET}\n[info] request {"messages":"${PRIVATE}"} in ${home}/proj\n`);
    await writeFile(join(mainLogs, "old.log"), "old");
    await utimes(join(mainLogs, "old.log"), new Date(2020, 0, 1), new Date(2020, 0, 1));
    await writeFile(join(mainLogs, "binary.log"), Buffer.from([0, 1, 2, 0]));
    await writeFile(join(agentLogs, "agent.jsonl"), `{"level":"info","text":"${PRIVATE}","customer":"${CLIENT}"}\n`);
    await writeFile(join(agentLogs, "settings.json"), `{"apiKey":"${SECRET}"}`);
    await writeFile(join(rollout, "model-io.jsonl"), PRIVATE);
    const trace = join(root, "task.otlp.json");
    await writeFile(trace, JSON.stringify({ resourceSpans: [{ spans: [{ name: "tool Bash", attributes: [{ key: "x", value: { stringValue: `Bearer ${SECRET}` } }] }] }] }));
    const saveParent = join(root, "saved");
    await mkdir(saveParent);
    let chooseDirectory: string | null = saveParent;
    const session = new SupportBundleSession({
      homeDir: home,
      logDirs: () => [{ dir: mainLogs, label: "main" }, { dir: agentLogs, label: "agent" }],
      readDiagnosticReport: async () => `Orvlet diagnostic report\nHome: ${home}\nkey=${SECRET}\n`,
      readAbout: () => "Version: 2026.10.11",
      chooseFiles: async () => [trace, join(root, "missing.json")],
      chooseDirectory: async () => chooseDirectory,
      now: () => new Date(2026, 9, 11, 12, 0, 0),
    });
    const picked = await session.pickFiles();
    assert.equal(picked.files.length, 1);
    assert.deepEqual(picked.refused, [{ name: "missing.json", reason: "not a readable file" }]);
    const request = {
      sections: ["diagnostics", "logs", "analytics", "exports"],
      excludedFiles: [] as string[],
      excludeTerms: [CLIENT],
      exportFileIds: [picked.files[0]!.id],
      usage,
      description: `Crash while helping ${CLIENT}`,
    };
    const first = await session.preview(request);
    assert.deepEqual(first.files.map((file) => file.name).sort(), [
      "analytics/usage-summary.json",
      "diagnostics/diagnostic-report.txt",
      "exports/task.otlp.json",
      "logs/agent-agent.jsonl",
      "logs/main-2026-10-11.log",
    ]);
    assert.ok(first.manifest.skipped.some((s) => s.name === "logs/main-binary.log" && s.reason === "not a text file"));
    assert.equal(first.files.some((file) => file.name.includes("old") || file.name.includes("settings") || file.name.includes("model-io")), false);
    // The user leaves the agent log out; the second preview is what Save writes.
    const second = await session.preview({ ...request, excludedFiles: ["logs/agent-agent.jsonl"] });
    assert.deepEqual(second.manifest.excludedByUser, [{ name: "logs/agent-agent.jsonl", section: "logs" }]);
    const previewText = JSON.stringify(second);
    for (const sentinel of [SECRET, PRIVATE, CLIENT]) assert.equal(previewText.includes(sentinel), false, sentinel);

    chooseDirectory = null;
    assert.deepEqual(await session.save({ previewId: second.previewId, issueDraft: "x" }), { status: "canceled" });
    assert.deepEqual(await readdir(saveParent), [], "cancel writes nothing");
    chooseDirectory = saveParent;
    const edited = `${second.issueDraft}\nMy edit mentions ${CLIENT} and key=${SECRET}.\n`;
    const saved = await session.save({ previewId: second.previewId, issueDraft: edited });
    assert.equal(saved.status, "saved");
    const dir = saved.status === "saved" ? saved.directory : "";
    assert.equal(dir, join(saveParent, "orvlet-support-bundle-20261011-120000"));
    const members = await walk(dir);
    assert.deepEqual(members.map((path) => path.slice(dir.length + 1)).sort(), [
      "files/analytics/usage-summary.json",
      "files/diagnostics/diagnostic-report.txt",
      "files/exports/task.otlp.json",
      "files/logs/main-2026-10-11.log",
      "issue-draft.md",
      "manifest.json",
    ]);
    for (const path of members) {
      const text = await readFile(path, "utf8");
      for (const sentinel of [SECRET, PRIVATE, CLIENT, home]) assert.equal(text.includes(sentinel), false, `${sentinel} in ${path}`);
      assert.equal((await stat(path)).mode & 0o077, 0, `${path} is private to the user`);
    }
    const manifest = supportBundleManifestSchema.parse(JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")));
    assert.equal(manifest.submitted, false);
    for (const file of manifest.files) {
      const text = await readFile(join(dir, "files", file.name), "utf8");
      assert.equal(createHash("sha256").update(text).digest("hex"), file.sha256, "saved bytes equal the previewed bytes");
      assert.equal(Buffer.byteLength(text), file.bytes);
    }
    const usageText = await readFile(join(dir, "files", "analytics", "usage-summary.json"), "utf8");
    assert.match(usageText, /"toolName": "Bash"/u);
    assert.doesNotMatch(usageText, /"directory"|"title"|"sessionId"/u);
    assert.match(await readFile(join(dir, "issue-draft.md"), "utf8"), /My edit mentions \[excluded\] and key=\*\*\*REDACTED\*\*\*/u);
    assert.deepEqual(await session.save({ previewId: "00000000-unknown", issueDraft: "" }), {
      status: "error",
      message: "This preview is no longer available. Preview the bundle again.",
    });

    // Reopen: reads the manifest and draft, edits only the draft, never submits.
    chooseDirectory = dir;
    const before = new Map(await Promise.all(members.map(async (path) => [path, await readFile(path, "utf8")] as const)));
    const opened = await session.openSaved();
    assert.equal(opened.status, "opened");
    if (opened.status !== "opened") return;
    assert.equal(opened.manifest.submitted, false);
    assert.deepEqual(await session.saveDraft({ openId: opened.openId, issueDraft: `${opened.issueDraft}\nMore detail.\n` }), { status: "saved" });
    for (const path of members) {
      const now = await readFile(path, "utf8");
      if (path.endsWith("issue-draft.md")) assert.match(now, /More detail\./u);
      else assert.equal(now, before.get(path), `${path} unchanged`);
    }
    chooseDirectory = saveParent;
    const notABundle = await session.openSaved();
    assert.equal(notABundle.status, "error");
    assert.deepEqual(connects, [], "no socket or fetch was attempted");
  } finally {
    net.Socket.prototype.connect = originalConnect;
    globalThis.fetch = originalFetch;
    await rm(root, { recursive: true, force: true });
  }
});

test("renderer requests are validated: unknown sections, paths and short exclusion words are refused", async () => {
  const session = new SupportBundleSession({
    homeDir: "/h",
    logDirs: () => [],
    readDiagnosticReport: async () => "",
    readAbout: () => "",
    chooseFiles: async () => null,
    chooseDirectory: async () => null,
  });
  const base = { sections: ["logs"], excludedFiles: [], excludeTerms: [], exportFileIds: [], usage: null, description: "" };
  await assert.rejects(session.preview({ ...base, sections: ["everything"] }));
  await assert.rejects(session.preview({ ...base, exportFileIds: ["/etc/passwd"] }));
  await assert.rejects(session.preview({ ...base, excludeTerms: ["ab"] }));
  await assert.rejects(session.preview({ ...base, extra: true }));
  assert.equal((await session.preview(base)).files.length, 0);
  assert.deepEqual(await session.pickFiles(), { files: [], refused: [] });
});

test("row 3170: guided triage exports a fresh redacted bundle under the given root, naming the data root and version", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-triage-export-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const session = new SupportBundleSession({
    homeDir: root,
    logDirs: () => [],
    readDiagnosticReport: async () => "Orvlet diagnostic report\n",
    readAbout: () => "Version: 2026.11.9",
    chooseFiles: async () => null,
    chooseDirectory: async () => {
      throw new Error("triage export must not open a picker");
    },
    now: () => new Date(2026, 10, 9, 12, 0, 0),
  });
  const exported = await session.exportForTriage({ root: join(root, "triage"), dataRoot: join(root, ".orvlet"), appVersion: "2026.11.9" });
  assert.equal(exported.status, "saved");
  if (exported.status !== "saved") return;
  assert.equal(exported.dataRoot, join(root, ".orvlet"));
  assert.equal(exported.appVersion, "2026.11.9");
  assert.match(exported.directory, /orvlet-triage-/u);
  const manifest = supportBundleManifestSchema.parse(JSON.parse(await readFile(join(exported.directory, "manifest.json"), "utf8")));
  assert.equal(manifest.submitted, false);
  assert.deepEqual(manifest.sections.filter((section) => section.selected).map((section) => section.id).sort(), ["diagnostics", "logs"]);
  assert.equal(await readFile(join(exported.directory, "issue-draft.md"), "utf8").then((text) => text.includes("Nothing was submitted")), true);
});
