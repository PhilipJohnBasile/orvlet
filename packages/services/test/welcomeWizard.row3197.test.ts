// Run with: pnpm exec tsx --test packages/services/test/welcomeWizard.row3197.test.ts
// Row 3197 (specs/onboarding.md, "Welcome wizard"): synthetic Claude Code, Codex and Pi
// histories only (authored here; no real agent home is read). Discovery groups sessions by
// their recorded working directory, lists git repositories first and marks only projects
// active in the last 30 days as default-selected; import reuses the conversation-import
// planner and bounds every conversation to 200 messages and the whole click to 200 sessions;
// cancelImport stops between sessions; a second import creates no task.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { convertPiSessionStrict } from "@orvlet/shared/conversation-import-sources";
import type { TaskBundle } from "@orvlet/shared/task-bundle";
import {
  WELCOME_WIZARD_MAX_MESSAGES_PER_CONVERSATION,
  WELCOME_WIZARD_MAX_TOTAL_SESSIONS,
  capWelcomeBundleMessages,
} from "@orvlet/shared/welcome-wizard";
import { createWelcomeWizard, discoverWelcomeProjects } from "../src/orvlet-agent/welcomeWizard.ts";
import type { ConversationImportLedger } from "../src/orvlet-agent/conversationImportLedger.ts";

const NOW = Date.UTC(2026, 10, 6, 12);
const line = (value: unknown) => JSON.stringify(value);

function claudeSession(
  sessionId: string,
  cwd: string,
  messages: readonly { role: "user" | "assistant"; text: string }[],
): string {
  return `${[
    line({ type: "session-owner", sessionId }),
    ...messages.map((message, index) =>
      line({
        type: message.role,
        sessionId,
        cwd,
        timestamp: new Date(NOW - messages.length + index).toISOString(),
        message: { role: message.role, content: message.text },
      }),
    ),
    "",
  ].join("\n")}`;
}

function codexSession(sessionId: string, cwd: string, text: string): string {
  return `${[
    line({
      timestamp: "2026-11-05T09:00:00Z",
      type: "session_meta",
      payload: { id: sessionId, cwd, originator: "codex_cli_rs" },
    }),
    line({
      timestamp: "2026-11-05T09:00:01Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      },
    }),
    line({
      timestamp: "2026-11-05T09:00:02Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Read the project." }],
      },
    }),
    "",
  ].join("\n")}`;
}

function piSession(sessionId: string, cwd: string, text: string): string {
  return `${[
    line({ type: "session", version: 3, id: sessionId, timestamp: "2026-11-05T08:00:00Z", cwd }),
    line({
      type: "message",
      timestamp: "2026-11-05T08:00:01Z",
      message: {
        role: "user",
        content: [{ type: "text", text }],
        timestamp: "2026-11-05T08:00:01Z",
      },
    }),
    line({
      type: "message",
      timestamp: "2026-11-05T08:00:02Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hidden" },
          { type: "text", text: "Read the project." },
          { type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } },
        ],
        timestamp: "2026-11-05T08:00:02Z",
      },
    }),
    line({
      type: "message",
      timestamp: "2026-11-05T08:00:03Z",
      message: {
        role: "toolResult",
        content: [{ type: "text", text: "file body" }],
        timestamp: "2026-11-05T08:00:03Z",
      },
    }),
    "",
  ].join("\n")}`;
}

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-welcome-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const gitProject = join(root, "projects", "git-app");
  const oldProject = join(root, "projects", "old-app");
  const piProject = join(root, "projects", "pi-app");
  await mkdir(join(gitProject, ".git"), { recursive: true });
  await mkdir(oldProject, { recursive: true });
  await mkdir(piProject, { recursive: true });

  const claudeRoot = join(root, "claude", "projects");
  await mkdir(join(claudeRoot, "-git-app"), { recursive: true });
  const longMessages = Array.from({ length: 250 }, (_, index) => ({
    role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
    text: `Message ${index + 1}`,
  }));
  const longClaude = join(claudeRoot, "-git-app", "claude-long.jsonl");
  await writeFile(longClaude, claudeSession("claude-long", gitProject, longMessages));
  const oldClaude = join(claudeRoot, "-old-app", "claude-old.jsonl");
  await mkdir(join(claudeRoot, "-old-app"), { recursive: true });
  await writeFile(
    oldClaude,
    claudeSession("claude-old", oldProject, [{ role: "user", text: "Old note" }]),
  );
  const old = new Date(NOW - 60 * 24 * 60 * 60 * 1_000);
  await utimes(oldClaude, old, old);

  const codexRoot = join(root, "codex", "sessions", "2026", "11", "05");
  await mkdir(codexRoot, { recursive: true });
  await writeFile(
    join(codexRoot, "rollout-2026-11-05T09-00-00-codex-1.jsonl"),
    codexSession("codex-1", gitProject, "Codex hello"),
  );

  const piRoot = join(root, "pi", "sessions", "--pi-app--");
  await mkdir(piRoot, { recursive: true });
  await writeFile(join(piRoot, "pi-1.jsonl"), piSession("pi-1", piProject, "Pi hello"));

  return {
    root,
    gitProject,
    oldProject,
    piProject,
    longClaude,
    oldClaude,
    roots: {
      "claude-code": [claudeRoot, join(root, "claude", "missing")],
      codex: [join(root, "codex", "sessions")],
      pi: [join(root, "pi", "sessions")],
    } as const,
  };
}

function memoryLedger(): ConversationImportLedger & { entries: Map<string, unknown> } {
  const entries = new Map<string, unknown>();
  return {
    entries,
    async lookup(identity) {
      return entries.get(identity) as never;
    },
    async record(entry) {
      entries.set(entry.identity, entry);
    },
  };
}

test("discovery groups by recorded cwd, lists git repositories first, and selects only 30-day projects", async (t) => {
  const f = await fixture(t);
  const discovery = await discoverWelcomeProjects({
    roots: f.roots,
    now: () => NOW,
    importBundle: async () => ({ taskId: "unused" }),
  });
  assert.deepEqual(
    discovery.projects.map((project) => project.workspacePath),
    [f.gitProject, f.piProject, f.oldProject],
    "git repository first, then newest activity",
  );
  const git = discovery.projects.find((project) => project.workspacePath === f.gitProject)!;
  const pi = discovery.projects.find((project) => project.workspacePath === f.piProject)!;
  const oldProject = discovery.projects.find((project) => project.workspacePath === f.oldProject)!;
  assert.equal(git.isGitRepository, true);
  assert.equal(pi.isGitRepository, false);
  assert.equal(git.defaultSelected, true);
  assert.equal(pi.defaultSelected, true);
  assert.equal(
    oldProject.defaultSelected,
    false,
    "activity older than 30 days is not selected by default",
  );
  assert.deepEqual(
    git.sources.map((source) => [source.source, source.sessionCount]),
    [
      ["claude-code", 1],
      ["codex", 1],
    ],
  );
  assert.equal(discovery.scannedSessions, 4);
  assert.equal(discovery.unexaminedSessions, 0);
  assert.deepEqual(discovery.missingRoots, [join(f.root, "claude", "missing")]);
});

test("import caps each conversation at 200 messages and a second import creates no task", async (t) => {
  const f = await fixture(t);
  const before = createHash("sha256")
    .update(await readFile(f.longClaude))
    .digest("hex");
  const imported: Array<{ workspacePath: string; fileName: string; bundle: TaskBundle }> = [];
  const ledger = memoryLedger();
  let nextId = 0;
  const wizard = createWelcomeWizard({
    roots: f.roots,
    now: () => NOW,
    ledger,
    taskExists: async () => true,
    async importBundle(params) {
      imported.push({
        workspacePath: params.workspacePath,
        fileName: params.fileName,
        bundle: params.bundle as TaskBundle,
      });
      nextId += 1;
      return { taskId: `task-${nextId}` };
    },
  });

  const first = await wizard.importProjects({
    workspacePaths: [f.gitProject, f.piProject, f.oldProject],
  });
  assert.equal(first.importedCount, 4);
  assert.equal(first.skippedCount, 0);
  assert.equal(first.refusedCount, 0);
  assert.equal(first.unavailableProjects.length, 0);
  const longRow = first.projects
    .flatMap((project) => project.imported)
    .find((row) => row.path === f.longClaude);
  assert.ok(longRow, "the long Claude Code conversation imported");
  assert.equal(longRow.messageCount, WELCOME_WIZARD_MAX_MESSAGES_PER_CONVERSATION);
  assert.equal(longRow.truncated, true);
  assert.ok(longRow.entryCount <= WELCOME_WIZARD_MAX_MESSAGES_PER_CONVERSATION);
  assert.equal(first.messageCount, 205);

  const longBundle = imported.find((call) => call.fileName === "claude-long.jsonl")!.bundle;
  const messages = longBundle.entries.filter(
    (entry) => entry.kind === "user" || entry.kind === "assistant",
  );
  assert.equal(messages.length, 200);
  assert.equal(longBundle.entries.filter((entry) => entry.kind === "tool").length, 0);
  const piBundle = imported.find((call) => call.fileName === "pi-1.jsonl")!.bundle;
  assert.equal(piBundle.source.kind, "pi");
  assert.ok(
    piBundle.entries.some((entry) => entry.kind === "tool" && entry.name === "read"),
    "Pi tool calls become inert entries",
  );
  const after = createHash("sha256")
    .update(await readFile(f.longClaude))
    .digest("hex");
  assert.equal(after, before, "the source file stayed byte-identical");

  const second = await wizard.importProjects({
    workspacePaths: [f.gitProject, f.piProject, f.oldProject],
  });
  assert.equal(second.importedCount, 0, "one source session creates one task");
  assert.equal(second.skippedCount, 4);
  assert.equal(ledger.entries.size, 4);
});

test("one import stops at the whole-import session bound across selected projects", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-welcome-bound-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const firstProject = join(root, "projects", "first");
  const secondProject = join(root, "projects", "second");
  await mkdir(firstProject, { recursive: true });
  await mkdir(secondProject, { recursive: true });
  const claudeRoot = join(root, "claude", "projects");
  const writeSessions = async (project: string, slug: string, count: number) => {
    const folder = join(claudeRoot, slug);
    await mkdir(folder, { recursive: true });
    await Promise.all(
      Array.from({ length: count }, (_, index) =>
        writeFile(
          join(folder, `${slug}-${index}.jsonl`),
          claudeSession(`${slug}-${index}`, project, [
            { role: "user", text: `Message ${index}` },
          ]),
        ),
      ),
    );
  };
  await writeSessions(firstProject, "-first", 120);
  await writeSessions(secondProject, "-second", 120);

  const imported: string[] = [];
  const wizard = createWelcomeWizard({
    roots: { "claude-code": [claudeRoot] },
    now: () => NOW,
    async importBundle(params) {
      imported.push(params.fileName);
      return { taskId: `task-${imported.length}` };
    },
  });
  const result = await wizard.importProjects({
    workspacePaths: [firstProject, secondProject],
  });
  assert.equal(
    imported.length,
    WELCOME_WIZARD_MAX_TOTAL_SESSIONS,
    "the Host starts at most the whole-import bound, not 50 projects × 200 sessions",
  );
  assert.equal(result.importedCount, WELCOME_WIZARD_MAX_TOTAL_SESSIONS);
  assert.equal(
    result.projects.reduce((total, project) => total + project.truncatedSessions, 0),
    40,
    "the sessions beyond the bound are reported, never silently dropped",
  );
});

test("cancelImport stops an in-flight import between sessions", async (t) => {
  const f = await fixture(t);
  let releaseFirst: (() => void) | null = null;
  let firstStarted: (() => void) | null = null;
  const started = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let importCalls = 0;
  const wizard = createWelcomeWizard({
    roots: f.roots,
    now: () => NOW,
    async importBundle() {
      importCalls += 1;
      if (importCalls === 1) {
        firstStarted?.();
        await firstGate;
      }
      return { taskId: `task-${importCalls}` };
    },
  });
  const pending = wizard.importProjects({
    workspacePaths: [f.gitProject],
    importId: "welcome-import-cancel-1",
  });
  await started;
  await wizard.cancelImport("welcome-import-cancel-1");
  releaseFirst?.();
  const result = await pending;
  assert.equal(importCalls, 1, "no session after the cancelled one starts");
  assert.equal(result.importedCount, 1, "the session already in progress is kept");
  assert.equal(result.canceled, true);
});

test("the 200-message cap keeps only message entries and reports truncation", () => {
  const bundle = {
    format: "orvlet-task",
    version: 1,
    exportedAt: new Date(NOW).toISOString(),
    title: "Long",
    source: { kind: "pi", app: "Pi" },
    redaction: { applied: true, count: 0 },
    entries: [
      ...Array.from({ length: 205 }, (_, index) => ({
        kind: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
        text: `Message ${index}`,
      })),
      { kind: "tool" as const, name: "read", subject: "README.md", status: "unknown" as const },
    ],
    fileChanges: [],
  } satisfies TaskBundle;
  const capped = capWelcomeBundleMessages(bundle);
  assert.equal(capped.messageCount, 200);
  assert.equal(capped.truncated, true);
  assert.equal(
    capped.bundle.entries.filter((entry) => entry.kind === "tool").length,
    0,
    "entries after the 200th message are dropped",
  );
});

test("Pi conversion refuses a malformed file whole and omits reasoning", () => {
  assert.throws(
    () =>
      convertPiSessionStrict({
        name: "bad.jsonl",
        text: `${line({ type: "session", id: "pi-bad", cwd: "/work/app" })}\nnot-json\n`,
      }),
    /not valid JSON/u,
  );
  const converted = convertPiSessionStrict({
    name: "pi-1.jsonl",
    text: piSession("pi-1", "/work/app", "Hello"),
  });
  assert.equal(converted.bundle.source.kind, "pi");
  assert.ok(converted.warnings.some((warning) => warning.includes("Reasoning omitted")));
});
