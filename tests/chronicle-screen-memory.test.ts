// Chronicle, local screen memory (specs/chronicle-screen-memory.md): the capture pipeline with a
// fake capture source and text recognizer (no screen is read), the store, and ChronicleSearch.
// Run: pnpm exec tsx --test tests/chronicle-screen-memory.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { clampChronicleSettings, isPrivateWindowTitle, prepareChronicleText, redactChronicleText, replaceChronicleSecretSpans } from "../packages/shared/src/chronicle.ts";
import { prepareBrowserMemoryText } from "../packages/shared/src/browser-memory.ts";
import { appendChronicleEntry, readChroniclePolicy, writeChroniclePolicy } from "../packages/shared/src/chronicle-node.ts";
import { classifyApprovalReviewerHardLimit } from "../apps/orvlet-cli/packages/core/src/permission/reviewer/hard-limits.ts";
import { appSettingsPatchSchema, appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";
import { createChronicleService, type ChronicleCapture } from "../packages/desktop/src/main/chronicle/chronicleService.ts";
import { createChronicleSearchToolEntry } from "../apps/orvlet-cli/packages/core/src/tool/handlers/chronicle-search.ts";
import { PermissionService } from "../apps/orvlet-cli/packages/core/src/permission/service.ts";
import { resolveRuntimePermissionCapability } from "../apps/orvlet-cli/packages/core/src/tool/executor/permission-capability.ts";

const DAY = 24 * 60 * 60 * 1000;

function harness(dir: string, captures: ChronicleCapture[], texts: string[]) {
  let clock = Date.parse("2026-09-29T10:00:00");
  const recognized: string[] = [];
  const statuses: string[] = [];
  const scheduled: Array<() => void> = [];
  const service = createChronicleService({
    storeDir: dir,
    capture: async () => captures.shift() ?? { ok: false, code: "no_window" },
    recognizeText: async (image) => {
      recognized.push(image.data);
      return texts.shift() ?? "";
    },
    onStatus: (status) => statuses.push(status.state),
    now: () => clock,
    schedule: (callback) => {
      scheduled.push(callback);
      return { cancel: () => undefined };
    },
  });
  return {
    service,
    recognized,
    statuses,
    scheduled,
    advance: (ms: number) => {
      clock += ms;
    },
    clock: () => clock,
  };
}

const shot = (app: string, extra: Partial<Extract<ChronicleCapture, { ok: true }>> = {}): ChronicleCapture => ({
  ok: true,
  app,
  mimeType: "image/jpeg",
  data: `image-of-${app}`,
  ...extra,
});

const on = clampChronicleSettings({ chronicleEnabled: true, chronicleExcludedApps: ["Messages", "com.example.secret"] });

test("settings: defaults, bounds and validation", () => {
  const defaults = appSettingsSchema.parse({});
  assert.deepEqual([defaults.chronicleEnabled, defaults.chronicleIntervalSeconds, defaults.chronicleRetentionDays, defaults.chronicleExcludedApps], [false, 60, 7, []]);
  assert.ok(!appSettingsPatchSchema.safeParse({ chronicleIntervalSeconds: 5 }).success);
  assert.ok(!appSettingsPatchSchema.safeParse({ chronicleRetentionDays: 365 }).success);
  assert.deepEqual(clampChronicleSettings({ chronicleIntervalSeconds: 1, chronicleRetentionDays: 99 }), { enabled: false, intervalSeconds: 30, retentionDays: 30, excludedApps: [], recordBrowsers: false });
  assert.equal(isPrivateWindowTitle("Private Browsing — Safari"), true);
  assert.equal(isPrivateWindowTitle("New Incognito Tab - Google Chrome"), true);
  assert.equal(isPrivateWindowTitle("Quarterly report.xlsx"), false);
  assert.match(prepareChronicleText("deploy with token ghp_abcdefghijklmnopqrstuvwxyz0123456789 today please")!, /\[redacted\]/u);
  assert.equal(prepareChronicleText("too short"), null);
});

test("redaction merges duplicate and overlapping secret spans and keeps the text after them", () => {
  // Found by the row 76 real-OCR run: GITHUB_TOKEN=ghp_… is reported by two rules with the same span,
  // and replacing both one by one cut the next line of screen text.
  const screen = "export GITHUB_TOKEN=ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE\nBuild failed after 41.7s (marmalade-otter cache miss)";
  assert.equal(prepareChronicleText(screen), "export GITHUB_TOKEN=[redacted]\nBuild failed after 41.7s (marmalade-otter cache miss)");
  const text = "aaaaSECRETSECRETSECRETbbbb";
  assert.equal(replaceChronicleSecretSpans(text, [{ start: 4, end: 22 }, { start: 4, end: 22 }]), "aaaa[redacted]bbbb", "duplicate");
  // A short span nested in a longer one: applied one by one, the marker grew the text and part of the
  // longer secret stayed visible.
  assert.equal(replaceChronicleSecretSpans(text, [{ start: 4, end: 22 }, { start: 8, end: 11 }]), "aaaa[redacted]bbbb", "nested");
  assert.equal(replaceChronicleSecretSpans(text, [{ start: 4, end: 14 }, { start: 10, end: 22 }]), "aaaa[redacted]bbbb", "overlapping");
  assert.equal(replaceChronicleSecretSpans("x1234y5678z", [{ start: 6, end: 10 }, { start: 1, end: 5 }]), "x[redacted]y[redacted]z", "separate spans, any order");
  assert.equal(replaceChronicleSecretSpans("unchanged", []), "unchanged");
});

test("a quoted credential header loses only its value; the rest of the line stays searchable", () => {
  // Row 76 verifier observation: the shared header rule cut `curl -H "Authorization: Bearer …" URL`
  // after the header, so the URL and the next arguments could not be found.
  const check = (screen: string, expected: string, label: string) => {
    const stored = redactChronicleText(screen);
    assert.equal(stored, expected, label);
    assert.equal(redactChronicleText(stored), stored, `${label}: ChronicleSearch's second redaction keeps it`);
  };
  check(
    'curl -H "Authorization: Bearer sk-ant-api03-Q7vR2mK9xT4wL8nB3cF6hJ1pD5sG0yZa" https://api.anthropic.com/v1/messages --data @pelican-payload.json',
    'curl -H "Authorization: [redacted]" https://api.anthropic.com/v1/messages --data @pelican-payload.json',
    "double quotes",
  );
  check("curl -H 'Authorization: Basic dXNlcjpodW50ZXIyMjIy' https://example.dev/pelican", "curl -H 'Authorization: [redacted]' https://example.dev/pelican", "single quotes");
  check(
    '-H "Authorization: Digest username=\\"user\\", response=\\"6629fae49393a05397450978507c4ef1\\"" pelican',
    '-H "Authorization: [redacted]" pelican',
    "escaped quotes stay inside the value",
  );
  check("“Authorization: Bearer abcDEF1234567890xyz” is the header for pelican", "“Authorization: [redacted]” is the header for pelican", "typographic quotes (OCR)");
  check(
    '-H "Cookie: session=abc123def456ghi; csrftoken=zzz999" -H "Set-Cookie: id=a3fWa; Path=/" pelican',
    '-H "Cookie: [redacted]" -H "Set-Cookie: [redacted]" pelican',
    "cookies, two headers on one line",
  );
  check('-H "Proxy-Authorization: Basic Zm9vOmJhcg==" pelican\nnext line kept', '-H "Proxy-Authorization: [redacted]" pelican\nnext line kept', "proxy header");
  // Without a closing quote on its line, or unquoted, the value has no other end: through the line end.
  check('-H "Authorization: Bearer abcDEF1234567890xyz pelican\nnext line kept', '-H "Authorization: [redacted]\nnext line kept', "unterminated quote");
  check("Authorization: Bearer abcDEF1234567890xyz pelican", "Authorization: [redacted]", "unquoted header");
  // Text that already holds the private-use sentinel characters keeps the conservative rule.
  check('echo "0" "Authorization: Bearer abcDEF1234567890xyz" pelican', 'echo "0" "Authorization: [redacted]', "sentinel lookalike");
  for (const secret of ["sk-ant-api03-Q7vR2mK9", "dXNlcjpodW50ZXIy", "6629fae49393", "abc123def456", "a3fWa", "Zm9vOmJhcg", "abcDEF1234567890xyz"]) {
    for (const screen of [
      `curl -H "Authorization: Bearer ${secret}" x`,
      `-H "Cookie: s=${secret}" x`,
      `“Authorization: Basic ${secret}” x`,
    ]) assert.ok(!redactChronicleText(screen).includes(secret), `${secret} never survives: ${screen}`);
  }
  // Browser memory collapses a page to one line: one quoted header no longer drops the rest of the page.
  assert.match(prepareBrowserMemoryText('Docs say send "Authorization: Bearer abcDEF1234567890xyz" then call the pelican endpoint for the result', 2_000), /\[redacted\]" then call the pelican endpoint/u);
});

test("the pipeline records text of other apps, skips what it must, and never prompts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-chronicle-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  const captures: ChronicleCapture[] = [
    { ok: false, code: "screen_recording_permission_missing" },
    shot("Terminal", { windowTitle: "zsh", bundleId: "com.apple.Terminal" }),
    shot("Terminal", { windowTitle: "zsh", bundleId: "com.apple.Terminal" }),
    shot("Messages"),
    shot("Secret App", { bundleId: "com.example.secret" }),
    shot("Safari", { windowTitle: "Private Browsing" }),
    { ok: false, code: "orvlet_frontmost" },
    shot("Notes", { windowTitle: "Ideas" }),
  ];
  const texts = [
    "error TS2322: Type 'string' is not assignable\nexport OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz123456",
    "error TS2322: Type 'string' is not assignable\nexport OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz123456",
    "short",
  ];
  const { service, recognized, statuses, scheduled, advance } = harness(dir, captures, texts);

  assert.equal(await service.tick(), "off", "nothing happens while off");
  assert.equal(recognized.length, 0);
  service.applySettings(on);
  assert.equal(scheduled.length, 2, "the hourly retention and the next tick are scheduled");

  assert.equal(await service.tick(), "permission-missing");
  assert.equal(service.status().state, "permission-missing");
  assert.equal(await service.tick(), "stored");
  advance(60_000);
  assert.equal(await service.tick(), "skipped", "the same text of the same window is not stored twice");
  assert.equal(await service.tick(), "skipped", "an excluded app by name");
  assert.equal(await service.tick(), "skipped", "an excluded app by bundle id");
  assert.equal(await service.tick(), "skipped", "a private window");
  assert.equal(await service.tick(), "skipped", "Orvlet in front");
  assert.equal(await service.tick(), "skipped", "text too short");
  assert.deepEqual(recognized, ["image-of-Terminal", "image-of-Terminal", "image-of-Notes"], "excluded, private and Orvlet windows are never read");
  assert.ok(statuses.includes("permission-missing") && statuses.includes("on"));

  const files = (await readdir(dir)).filter((name) => name.endsWith(".jsonl"));
  assert.deepEqual(files, ["2026-09-29.jsonl"]);
  const lines = (await readFile(join(dir, files[0]!), "utf8")).trim().split("\n");
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]!);
  assert.deepEqual([entry.app, entry.bundleId, entry.windowTitle], ["Terminal", "com.apple.Terminal", "zsh"]);
  assert.match(entry.text, /TS2322/u);
  assert.doesNotMatch(entry.text, /sk-abcdef/u, "secrets are redacted before storage");
  assert.doesNotMatch(JSON.stringify(entry), /image-of/u, "no image data is stored");
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(join(dir, files[0]!))).mode & 0o777, 0o600);

  // Turning it off stops at once; delete removes the entries.
  service.applySettings({ ...on, enabled: false });
  assert.equal(service.status().state, "off");
  assert.equal(await service.tick(), "off");
  await service.deleteAll();
  assert.deepEqual(await readdir(dir), ["policy.json"]);
  service.dispose();
});

test("Delete wins over a capture whose write is already under way", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-chronicle-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  let writing: () => void = () => undefined;
  const started = new Promise<void>((resolve) => (writing = resolve));
  let finish: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (finish = resolve));
  const service = createChronicleService({
    storeDir: dir,
    capture: async () => shot("Notes", { windowTitle: "Plan" }),
    recognizeText: async () => "The plan for the launch next week is ready for review.",
    now: () => Date.parse("2026-09-29T10:00:00"),
    schedule: () => ({ cancel: () => undefined }),
    // The write starts, then waits while Delete is requested.
    appendEntry: async (storeDir, entry) => {
      writing();
      await held;
      await appendChronicleEntry(storeDir, entry);
    },
  });
  service.applySettings(on);
  const ticking = service.tick();
  await started;
  const deleting = service.deleteAll();
  // Hold the write until Delete finished, or for 100 ms when Delete (correctly) waits for the write.
  await Promise.race([deleting, new Promise((resolve) => setTimeout(resolve, 100))]);
  finish();
  await Promise.all([ticking, deleting]);
  assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".jsonl")), [], "the entry written during Delete is gone");
  assert.deepEqual(service.status(), { state: "on", entriesToday: 0 }, "the status shows the reset: no entries, no last capture");

  // A capture that reaches the chain after Delete was requested does not write at all.
  let appended = 0;
  const later = createChronicleService({
    storeDir: dir,
    capture: async () => shot("Notes", { windowTitle: "Plan 2" }),
    recognizeText: async () => "Another plan for the launch next week is ready for review.",
    now: () => Date.parse("2026-09-29T10:00:00"),
    schedule: () => ({ cancel: () => undefined }),
    appendEntry: async (storeDir, entry) => {
      appended += 1;
      await appendChronicleEntry(storeDir, entry);
    },
  });
  later.applySettings(on);
  const blocker = later.prune();
  const second = later.tick();
  await later.deleteAll();
  await Promise.all([blocker, second]);
  assert.equal(appended, 0, "the queued write saw the new generation");
  service.dispose();
  later.dispose();
});

test("an entry whose write finishes during a pause is counted", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-chronicle-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  let writing: () => void = () => undefined;
  const started = new Promise<void>((resolve) => (writing = resolve));
  let finish: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (finish = resolve));
  const service = createChronicleService({
    storeDir: dir,
    capture: async () => shot("Notes", { windowTitle: "Plan" }),
    recognizeText: async () => "The plan for the launch next week is ready for review.",
    now: () => Date.parse("2026-09-29T10:00:00"),
    schedule: () => ({ cancel: () => undefined }),
    appendEntry: async (storeDir, entry) => {
      writing();
      await held;
      await appendChronicleEntry(storeDir, entry);
    },
  });
  service.applySettings(on);
  const ticking = service.tick();
  await started;
  service.setPaused("locked", true);
  finish();
  assert.equal(await ticking, "stored");
  assert.equal((await readdir(dir)).filter((name) => name.endsWith(".jsonl")).length, 1);
  assert.equal((service.status() as { entriesToday?: number }).entriesToday, 1, "the stored entry is counted");
  service.dispose();
});

test("turning Chronicle off or disposing it during a write: the entry counts, the status stays off", async (t) => {
  for (const mode of ["off-during-write", "dispose-during-write", "delete-then-pause"] as const) {
    const dir = await mkdtemp(join(tmpdir(), "orvlet-chronicle-"));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
    let writing: () => void = () => undefined;
    const started = new Promise<void>((resolve) => (writing = resolve));
    let finish: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (finish = resolve));
    const statuses: string[] = [];
    const service = createChronicleService({
      storeDir: dir,
      onStatus: (status) => statuses.push(status.state),
      capture: async () => shot("Notes", { windowTitle: "Plan" }),
      recognizeText: async () => "The plan for the launch next week is ready for review.",
      now: () => Date.parse("2026-09-29T10:00:00"),
      schedule: () => ({ cancel: () => undefined }),
      appendEntry: async (storeDir, entry) => {
        writing();
        await held;
        await appendChronicleEntry(storeDir, entry);
      },
    });
    service.applySettings(on);
    const ticking = service.tick();
    await started;
    let deleting: Promise<void> | undefined;
    if (mode === "off-during-write") service.applySettings({ ...on, enabled: false });
    if (mode === "dispose-during-write") service.dispose();
    if (mode === "delete-then-pause") {
      deleting = service.deleteAll();
      service.setPaused("locked", true);
    }
    const before = statuses.length;
    finish();
    const result = await ticking;
    await deleting;
    if (mode === "delete-then-pause") {
      assert.equal(result, "off", "the deleted entry is not counted");
      assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".jsonl")), []);
    } else {
      assert.equal(result, "stored", `${mode}: the entry was written`);
      assert.deepEqual(statuses.slice(before), [], `${mode}: no status is published after the write`);
    }
    if (mode === "off-during-write") assert.equal(service.status().state, "off");
    service.dispose();
  }
});

test("after dispose nothing publishes or schedules: not deleteAll, not a tick, not a retention pass", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-chronicle-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  const statuses: string[] = [];
  const scheduled: Array<() => void> = [];
  const service = createChronicleService({
    storeDir: dir,
    onStatus: (status) => statuses.push(status.state),
    capture: async () => shot("Notes", { windowTitle: "Plan" }),
    recognizeText: async () => "The plan for the launch next week is ready for review.",
    now: () => Date.parse("2026-09-29T10:00:00"),
    schedule: (callback) => {
      scheduled.push(callback);
      return { cancel: () => undefined };
    },
  });
  service.applySettings(on);
  // The reviewer's sequence: a retention timer is pending, the service is disposed, then Delete,
  // a tick, the pending retention callback and new settings arrive.
  const pendingPrune = scheduled[0]!;
  service.dispose();
  const statusesAtDispose = statuses.length;
  const scheduledAtDispose = scheduled.length;
  await service.deleteAll();
  assert.equal(await service.tick(), "off");
  pendingPrune();
  await service.prune();
  await new Promise((resolve) => setImmediate(resolve));
  service.applySettings(on);
  assert.equal(statuses.length, statusesAtDispose, "no status after dispose");
  assert.equal(scheduled.length, scheduledAtDispose, "nothing re-armed after dispose");
});

test("retention prunes old day files", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-chronicle-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  await writeFile(join(dir, "2026-09-01.jsonl"), "{}\n");
  await writeFile(join(dir, "2026-09-27.jsonl"), "{}\n");
  await writeFile(join(dir, "notes.txt"), "not ours\n");
  const { service } = harness(dir, [shot("Notes", { windowTitle: "Plan" })], ["The plan for the launch next week is ready."]);
  service.applySettings({ ...on, retentionDays: 3 });
  assert.equal(await service.tick(), "stored");
  assert.deepEqual((await readdir(dir)).sort(), ["2026-09-27.jsonl", "2026-09-29.jsonl", "notes.txt", "policy.json"]);
  service.dispose();
});

test("ChronicleSearch reads what the pipeline stored; it asks every time in every mode", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-chronicle-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  const { service, advance, clock } = harness(
    dir,
    [shot("Terminal", { windowTitle: "build" }), shot("Mail", { windowTitle: "Invoice 88" })],
    [
      "npm run build\nerror TS2322: Type 'string' is not assignable to type 'number'\nFound 1 error in src/app.ts",
      "Invoice 88 from Acme is due on October 3\nTotal 1,240.00 EUR\nPay by bank transfer",
    ],
  );
  service.applySettings(on);
  await service.tick();
  advance(60_000);
  await service.tick();
  const tool = createChronicleSearchToolEntry({ storeDir: () => dir, now: () => clock() + 1000, platform: "darwin" });
  const search = async (input: Record<string, unknown>) => (await tool.handler(input, {} as never)) as { text: string; count: number };

  const hit = await search({ query: "TS2322 error" });
  assert.equal(hit.count, 1);
  assert.match(hit.text, /Terminal — build/u);
  assert.match(hit.text, /untrusted content/u);
  assert.match((await search({ query: "invoice due" })).text, /Mail — Invoice 88\nInvoice 88 from Acme/u);
  assert.equal((await search({ query: "invoice", app: "Terminal" })).count, 0);
  assert.equal((await search({ query: "error invoice" })).count, 0, "all words must match one entry");
  assert.equal((await search({ query: "a", limit: 1 })).count, 1);
  const old = createChronicleSearchToolEntry({ storeDir: () => dir, now: () => clock() + 3 * DAY, platform: "darwin" });
  assert.match(((await old.handler({ query: "error" }, {} as never)) as { text: string }).text, /no screen memory/u, "outside the time window");
  const elsewhere = createChronicleSearchToolEntry({ storeDir: () => dir, platform: "linux" });
  assert.equal(((await elsewhere.handler({ query: "error" }, {} as never)) as { result?: boolean }).result, false);

  const decide = (rules: Record<string, unknown> | null, mode: "build" | "plan" | "yolo" = "build") =>
    new PermissionService().checkPermission(
      { toolName: "ChronicleSearch", input: { query: "x" }, riskLevel: tool.metadata.riskLevel, mode },
      resolveRuntimePermissionCapability(tool, { query: "x" }, {}),
      rules as never,
    );
  const allowRule = { version: 1, allow: [{ toolName: "ChronicleSearch" }] };
  for (const mode of ["build", "plan", "yolo"] as const) {
    assert.equal(decide(null, mode).decision, "ask", mode);
    assert.equal(decide(allowRule, mode).decision, "ask", `${mode}: a project rule does not skip it`);
    assert.equal(decide(null, mode).alwaysAsk, true, mode);
  }
  assert.deepEqual(tool.permission?.askOptions, { allowAlways: false });
  assert.equal(
    classifyApprovalReviewerHardLimit({ toolName: "ChronicleSearch", input: { query: "x" }, riskLevel: "high" }).limited,
    true,
    "the approval reviewer never answers it",
  );
  service.dispose();
});

test("ChronicleSearch redacts again, caps its output and never returns entries past the retention", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-chronicle-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  const now = Date.parse("2026-09-29T12:00:00");
  // Written by an older build without the capture filter.
  await appendChronicleEntry(dir, { id: "a", capturedAt: now - 60_000, app: "Terminal", windowTitle: "env", text: "export API_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789\ndeploy ok" });
  await appendChronicleEntry(dir, { id: "b", capturedAt: now - 2 * DAY, app: "Notes", text: "deploy notes from two days ago with enough words" });
  for (let index = 0; index < 30; index += 1) {
    await appendChronicleEntry(dir, { id: `c${index}`, capturedAt: now - 120_000 - index, app: "Log", text: `deploy line ${index} ${"x".repeat(3_000)}` });
  }
  await writeChroniclePolicy(dir, { retentionDays: 1 });
  const tool = createChronicleSearchToolEntry({ storeDir: () => dir, now: () => now, platform: "darwin" });
  const result = (await tool.handler({ query: "deploy", since_hours: 72, limit: 50 }, {} as never)) as { text: string; count: number };
  assert.doesNotMatch(result.text, /ghp_abcdef/u);
  assert.match(result.text, /\[redacted\]/u);
  assert.doesNotMatch(result.text, /two days ago/u, "the 1-day retention caps the window");
  assert.ok(result.count <= 20, "at most 20 entries");
  assert.ok(result.text.length <= 8_000 + 20, `result is capped (${result.text.length})`);
});

test("browsers are skipped unless opted in; private windows by title even then", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-chronicle-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  const text = "A long enough page text about the quarterly plan";
  const { service, recognized } = harness(
    dir,
    [
      shot("Google Chrome", { bundleId: "com.google.chrome", windowTitle: "Docs" }),
      shot("Arc", { windowTitle: "Docs" }),
      shot("Safari", { bundleId: "com.apple.Safari", windowTitle: "Docs" }),
      shot("Safari", { bundleId: "com.apple.Safari", windowTitle: "Private Browsing — Docs" }),
    ],
    [text, text],
  );
  service.applySettings(on);
  assert.equal(await service.tick(), "skipped");
  assert.equal(await service.tick(), "skipped", "a browser recognized by name");
  assert.deepEqual(recognized, [], "browser windows are never read by default");
  service.applySettings({ ...on, recordBrowsers: true });
  assert.equal(await service.tick(), "stored");
  assert.equal(await service.tick(), "skipped", "a private window by its title");
  assert.equal(recognized.length, 1);
  await service.prune(); // let the background retention pass finish before cleanup
  service.dispose();
});

test("nothing is captured while locked or asleep; delete and a lock stop an in-flight capture", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-chronicle-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  let captures = 0;
  let during: (() => void | Promise<void>) | null = null;
  const service = createChronicleService({
    storeDir: dir,
    capture: async () => {
      captures += 1;
      return shot("Notes", { windowTitle: `W${captures}` });
    },
    recognizeText: async () => {
      await during?.();
      return "Enough text to be stored as an entry in the store";
    },
    schedule: () => ({ cancel: () => undefined }),
  });
  service.applySettings(on);
  service.setPaused("locked", true);
  assert.equal(await service.tick(), "paused");
  assert.equal(captures, 0, "the screen is not read while locked");
  service.setPaused("locked", false);
  service.setPaused("asleep", true);
  assert.equal(await service.tick(), "paused");
  service.setPaused("asleep", false);

  during = () => service.setPaused("locked", true);
  assert.equal(await service.tick(), "off", "a lock during a capture stores nothing");
  service.setPaused("locked", false);
  during = () => service.deleteAll();
  assert.equal(await service.tick(), "off", "a delete during a capture stores nothing");
  during = null;
  assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".jsonl")), []);
  assert.equal(await service.tick(), "stored");
  await service.prune();
  service.dispose();
});

test("retention runs while Chronicle is off and records the policy for search", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-chronicle-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  await writeFile(join(dir, "2020-01-01.jsonl"), "{}\n");
  const scheduled: number[] = [];
  const service = createChronicleService({
    storeDir: dir,
    capture: async () => ({ ok: false, code: "no_window" }),
    recognizeText: async () => "",
    schedule: (_callback, delay) => {
      scheduled.push(delay);
      return { cancel: () => undefined };
    },
  });
  service.applySettings({ ...on, enabled: false, retentionDays: 2 });
  await service.prune();
  assert.deepEqual(await readdir(dir), ["policy.json"]);
  assert.deepEqual(await readChroniclePolicy(dir), { retentionDays: 2 });
  assert.ok(scheduled.includes(60 * 60 * 1000), "an hourly retention timer runs even when off");
  service.dispose();
});
