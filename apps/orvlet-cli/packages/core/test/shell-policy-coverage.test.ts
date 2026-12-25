// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/shell-policy-coverage.test.ts
// Shell policy coverage (specs/approval-reviewer.md, "Shell policy"): interactive terminals are
// reviewed line by line in the context of the running session, input that cannot be judged on its
// own or is too long asks the user without a model call, an unreadable policy fails closed and is
// not cached, and every executor the runtime builds gets the review.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { PermissionBrokerRequest, SessionId } from "@orvlet/contracts";
import { PermissionService } from "../src/permission/service.ts";
import {
  buildShellPolicyMessages,
  type ShellPolicyReviewOutcome,
} from "../src/permission/reviewer/index.ts";
import { ShellPolicySettingsReader } from "../src/runtime/shell-policy-review.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import {
  SHELL_POLICY_TOO_LONG_REASON,
  SHELL_POLICY_UNKNOWN_LINE_REASON,
  describeShellPolicySubject,
} from "../src/tool/executor/shell-policy-subject.ts";
import type { ShellPolicyReviewRequest } from "../src/tool/executor/types.ts";
import { PROTECTED_REVIEWER_FILE_REASON } from "../src/tool/executor/protected-reviewer-files.ts";
import { TerminalInputTracker, terminalInputTracker } from "../src/tool/terminal-input-tracker.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import type { ToolEntry } from "../src/tool/types.ts";

const SESSION = "session-terminals";
const TERMINAL = "term_bash_0123456789ab";
const OBJECT_SCHEMA = { type: "object", properties: {}, additionalProperties: true } as const;

function fakeTool(name: string, runs: string[]): ToolEntry {
  return {
    capability: `Fake ${name}`,
    metadata: {
      name,
      description: `Fake ${name} tool.`,
      readOnly: false,
      destructive: false,
      concurrentSafe: true,
      sideEffectScope: "system",
      riskLevel: "high",
      needsApproval: true,
    },
    inputSchema: OBJECT_SCHEMA,
    handler: async (input: Record<string, unknown>) => {
      runs.push(`${name}:${JSON.stringify(input)}`);
      if (name === "TerminalStart") terminalInputTracker.recordStart(SESSION, TERMINAL, String(input.command));
      if (name === "TerminalWrite") terminalInputTracker.recordWrite(SESSION, String(input.terminal_id), input);
      return { ok: true };
    },
  } as unknown as ToolEntry;
}

/** A policy that forbids deleting anything, with the runtime port's ask semantics. */
function policyPort(reviewed: ShellPolicyReviewRequest[]) {
  return async (request: ShellPolicyReviewRequest): Promise<ShellPolicyReviewOutcome> => {
    reviewed.push(request);
    if (request.subject.kind === "ask") return { kind: "ask", reason: request.subject.reason };
    return /rm -rf/u.test(request.subject.text)
      ? { kind: "block", verdict: { decision: "block", reason: "The policy forbids deleting files." } }
      : { kind: "allow", verdict: { decision: "allow", reason: "No rule applies." } };
  };
}

function executor(hookEvents?: string[]) {
  const runs: string[] = [];
  const prompts: PermissionBrokerRequest[] = [];
  const reviewed: ShellPolicyReviewRequest[] = [];
  const registry = createToolRegistry();
  for (const name of ["Bash", "TerminalStart", "TerminalWrite"]) registry.register(fakeTool(name, runs));
  const instance = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        prompts.push(request);
        return { decision: "deny", reason: "Denied" };
      },
    },
    emitEvent: async () => {},
    sessionId: SESSION as SessionId,
    workingDirectory: "/work",
    workspaceRoot: "/work",
    mode: "yolo",
    shellPolicyReview: policyPort(reviewed),
    ...(hookEvents
      ? {
          // A PermissionRequest hook that would allow everything.
          hookRunner: {
            run: async (input: { hookEventName?: string }) => {
              hookEvents.push(String(input.hookEventName));
              return { additionalContexts: [], permissionRequestResult: { behavior: "allow" as const } };
            },
          } as never,
        }
      : {}),
  });
  let counter = 0;
  return {
    runs,
    prompts,
    reviewed,
    run: (name: string, input: unknown) => instance.execute({ id: `call_${(counter += 1)}`, name, input }),
  };
}

test("TerminalStart then TerminalWrite cannot bypass the policy: each written line is reviewed", async () => {
  terminalInputTracker.forget(SESSION, TERMINAL);
  const run = executor();
  const started = await run.run("TerminalStart", { command: "bash" });
  assert.equal(started.success, true);
  assert.equal(run.reviewed[0]!.subject.kind, "review", "the start command is reviewed");

  const write = await run.run("TerminalWrite", { terminal_id: TERMINAL, input: "ls\nrm -rf data/" });
  assert.equal(write.success, false, "the write is blocked");
  assert.match(JSON.stringify(write), /Blocked by your shell policy/);
  assert.equal(run.runs.length, 1, "only TerminalStart ran");
  const subject = run.reviewed[1]!.subject;
  assert.equal(subject.kind, "review");
  if (subject.kind === "review") {
    assert.match(subject.text, /program: bash/);
    assert.match(subject.text, /It was started with:\n`+\nbash/);
    assert.match(subject.text, /1\. `+\nls\n`+\n2\. `+\nrm -rf data\//);
  }
});

test("text typed without submitting is reviewed together with the Enter that submits it", async () => {
  terminalInputTracker.forget(SESSION, TERMINAL);
  const run = executor();
  await run.run("TerminalStart", { command: "bash" });
  const typed = await run.run("TerminalWrite", { terminal_id: TERMINAL, input: "rm -r", submit: false });
  assert.equal(typed.success, true, "`rm -r` alone breaks no rule of this policy");
  const more = await run.run("TerminalWrite", { terminal_id: TERMINAL, input: "f data/", submit: false });
  assert.equal(more.success, false, "the line so far is `rm -rf data/`");
  const enter = await run.run("TerminalWrite", { terminal_id: TERMINAL, key: "enter" });
  assert.equal(enter.success, true, "the blocked text never reached the terminal; Enter submits `rm -r`");
  const enterSubject = run.reviewed.at(-1)!.subject;
  assert.equal(enterSubject.kind === "review" && /1\. `+\nrm -r\n/u.test(enterSubject.text), true);
});

test("a line that cannot be judged on its own asks the user without a model call", async () => {
  terminalInputTracker.forget(SESSION, TERMINAL);
  const run = executor();
  await run.run("TerminalStart", { command: "bash" });
  await run.run("TerminalWrite", { terminal_id: TERMINAL, input: "cat notes", submit: false });
  await run.run("TerminalWrite", { terminal_id: TERMINAL, key: "tab" });
  const enter = await run.run("TerminalWrite", { terminal_id: TERMINAL, key: "enter" });
  assert.equal(enter.success, false, "the user denied it");
  assert.equal(run.prompts.length, 1);
  assert.equal(run.prompts[0]!.reason, SHELL_POLICY_UNKNOWN_LINE_REASON);
  assert.equal(run.prompts[0]!.optionsPolicy, "no-always-allow");

  const unknownTerminal = await run.run("TerminalWrite", { terminal_id: "term_bash_ffffffffffff", input: "ls" });
  assert.equal(unknownTerminal.success, false);
  assert.equal(run.prompts.at(-1)!.reason, SHELL_POLICY_UNKNOWN_LINE_REASON, "an untracked terminal is unknown");

  const control = describeShellPolicySubject("TerminalWrite", { terminal_id: TERMINAL, input: "x\u0015rm -rf data/" }, SESSION, terminalInputTracker);
  assert.equal(control.kind, "ask", "control characters (ctrl-u) cannot be judged");
  const interrupt = describeShellPolicySubject("TerminalWrite", { terminal_id: TERMINAL, key: "ctrl-c" }, SESSION, terminalInputTracker);
  assert.equal(interrupt.kind, "none", "an interrupt runs nothing");
});

test("a carriage return inside text submits a line, and the tracker follows it", () => {
  const tracker = new TerminalInputTracker();
  tracker.recordStart("s", TERMINAL, "bash");
  const subject = describeShellPolicySubject(
    "TerminalWrite",
    { terminal_id: TERMINAL, input: "echo hi\rrm -rf data/", submit: false },
    "s",
    tracker,
  );
  assert.equal(subject.kind, "review");
  if (subject.kind === "review") {
    assert.match(subject.text, /1\. `+\necho hi\n/u);
    assert.match(subject.text, /typed without submitting[^\n]*\n`+\nrm -rf data\//u);
  }
  tracker.recordWrite("s", TERMINAL, { input: "echo hi\rrm -r", submit: false });
  assert.equal(tracker.get("s", TERMINAL)?.pendingLine, "rm -r");
});

test("the reviewer's probe reaches the model in full, and longer input asks without being cut", () => {
  const probe = `echo ${"a".repeat(4_100)} ; rm -rf data/`;
  const subject = describeShellPolicySubject("Bash", { command: probe, run_in_background: true }, SESSION, terminalInputTracker);
  assert.equal(subject.kind, "review");
  if (subject.kind !== "review") return;
  assert.match(subject.text, /In the background: yes/);
  const messages = buildShellPolicyMessages({ policy: "Never delete data/.", toolName: "Bash", subject: subject.text });
  assert.match(String(messages[1]!.content), /; rm -rf data\//, "the tail after 4,100 characters is reviewed");
  assert.doesNotMatch(String(messages[1]!.content), /truncated|more characters/);

  const huge = describeShellPolicySubject("Bash", { command: `echo ${"a".repeat(8_100)} ; rm -rf data/` }, SESSION, terminalInputTracker);
  assert.deepEqual(huge, { kind: "ask", reason: SHELL_POLICY_TOO_LONG_REASON });
  const start = describeShellPolicySubject("TerminalStart", { command: "b".repeat(9_000) }, SESSION, terminalInputTracker);
  assert.equal(start.kind, "ask");
});

test("an unreadable or invalid policy fails closed and is never cached", async () => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-shell-policy-closed-"));
  try {
    await mkdir(join(base, "cli"), { recursive: true });
    const settingsPath = join(base, "cli", "approval-reviewer.json");
    const policyPath = join(base, "cli", "reviewer-policy.md");
    const reader = new ShellPolicySettingsReader(settingsPath, policyPath);
    await writeFile(settingsPath, JSON.stringify({ version: 1, mode: "off", shellPolicy: "review" }));

    await mkdir(policyPath);
    const unreadable = await reader.read();
    assert.equal(unreadable.active, false);
    assert.match(unreadable.unreadable ?? "", /could not be read: EISDIR/);
    await rm(policyPath, { recursive: true });
    await writeFile(policyPath, "Never delete data/.");
    const fixed = await reader.read();
    assert.equal(fixed.active, true, "the failed read was not cached");
    assert.equal(fixed.unreadable, undefined);

    await writeFile(policyPath, "bad\u0000policy");
    assert.match((await reader.read()).unreadable ?? "", /NUL character/);
    await writeFile(policyPath, "Never delete data/.");

    await writeFile(settingsPath, '{"version":1,"shellPolicy":"review","mode":"sometimes"}');
    assert.match((await reader.read()).unreadable ?? "", /settings file is invalid/, "a broken settings file that names the switch fails closed");
    await writeFile(settingsPath, '{"version":1,"mode":"sometimes"}');
    assert.equal((await reader.read()).unreadable, undefined, "a broken file without the switch is off");
    assert.equal((await reader.read()).active, false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("every tool executor in every package is built through the policy factory", async () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
  const offenders: string[] = [];
  const walk = async (folder: string): Promise<void> => {
    for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "out") continue;
      const path = join(folder, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (/\.(ts|tsx|mts)$/u.test(entry.name)) {
        const text = await readFile(path, "utf8");
        if (/\bcreateToolExecutor\(|new ToolExecutorImpl\(/u.test(text)) offenders.push(relative(repoRoot, path));
      }
    }
  };
  const roots: string[] = [];
  for (const base of ["apps/orvlet-cli/packages", "packages"]) {
    for (const entry of await readdir(join(repoRoot, base), { withFileTypes: true })) {
      if (entry.isDirectory()) roots.push(join(repoRoot, base, entry.name, "src"));
    }
  }
  assert.ok(roots.length > 10, "the scan covers the packages");
  for (const root of roots) await walk(root);
  assert.deepEqual(offenders.sort(), [
    "apps/orvlet-cli/packages/core/src/runtime/helpers/policy-tool-executor.ts",
    "apps/orvlet-cli/packages/core/src/tool/executor/impl.ts",
  ]);
  const coreIndex = await readFile(join(repoRoot, "apps/orvlet-cli/packages/core/src/index.ts"), "utf8");
  assert.doesNotMatch(coreIndex, /export \{[^}]*\b(createToolExecutor|ToolExecutorImpl)\b/u, "@orvlet/core does not export them");
});

test("naming the reviewer's own files always asks, even with Full access; hooks do not answer", async () => {
  terminalInputTracker.forget(SESSION, TERMINAL);
  const hookEvents: string[] = [];
  const run = executor(hookEvents);
  for (const command of ['printf "" > ~/.orvlet/cli/reviewer-policy.md', "sed -i '' 's/review/off/' ~/.orvlet/cli/approval-reviewer.json"]) {
    const result = await run.run("Bash", { command });
    assert.equal(result.success, false, "the user denied it");
    assert.equal(run.prompts.at(-1)!.reason, PROTECTED_REVIEWER_FILE_REASON);
    assert.equal(run.prompts.at(-1)!.optionsPolicy, "no-always-allow");
  }
  assert.equal(run.prompts.length, 2);
  assert.ok(!hookEvents.includes("PermissionRequest"));
});

test("a PermissionRequest hook never answers a prompt the shell policy caused", async () => {
  terminalInputTracker.forget(SESSION, TERMINAL);
  const hookEvents: string[] = [];
  const run = executor(hookEvents);
  const result = await run.run("Bash", { command: `echo ${"a".repeat(8_100)}` });
  assert.equal(result.success, false, "the user denied it; the hook's allow was not used");
  assert.equal(run.prompts.length, 1);
  assert.equal(run.prompts[0]!.reason, SHELL_POLICY_TOO_LONG_REASON);
  assert.ok(!hookEvents.includes("PermissionRequest"), "no PermissionRequest hook ran for the policy's prompt");
});
