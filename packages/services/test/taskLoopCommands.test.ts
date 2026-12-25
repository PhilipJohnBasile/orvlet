// specs/task-loops.md "Commands", heartbeat replies and the usage-limit stop rule (pure helpers in
// @orvlet/shared/task-loops).
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildHeartbeatPrompt,
  buildRalphFollowUp,
  formatTaskLoopDuration,
  HEARTBEAT_DEFAULT_PROMPT,
  isUsageLimitFailure,
  parseHeartbeatReply,
  parseTaskLoopCommand,
  parseTaskLoopDuration,
  resolveHeartbeatDelay,
} from "@orvlet/shared";

test("durations parse seconds, minutes, hours and combinations", () => {
  assert.equal(parseTaskLoopDuration("30s"), 30_000);
  assert.equal(parseTaskLoopDuration("5m"), 300_000);
  assert.equal(parseTaskLoopDuration("2h"), 7_200_000);
  assert.equal(parseTaskLoopDuration("1h30m"), 5_400_000);
  assert.equal(parseTaskLoopDuration("5"), null);
  assert.equal(parseTaskLoopDuration("m"), null);
  assert.equal(parseTaskLoopDuration("5x"), null);
  assert.equal(formatTaskLoopDuration(90_000), "1m30s");
});

test("/loop needs an interval in range and a prompt; options precede the prompt", () => {
  const parsed = parseTaskLoopCommand("/loop 30s --times 3 say hello --times 9");
  assert.deepEqual(parsed, {
    ok: true,
    name: "loop",
    command: { kind: "interval", intervalMs: 30_000, prompt: "say hello --times 9", maxIterations: 3 },
  });
  assert.equal(parseTaskLoopCommand("/loop say hello")?.ok, false);
  assert.match((parseTaskLoopCommand("/loop 5s hi") as { message: string }).message, /between 10s and 24h/);
  assert.match((parseTaskLoopCommand("/loop 5m") as { message: string }).message, /needs a prompt/);
  assert.match((parseTaskLoopCommand("/loop 5m --times 0 x") as { message: string }).message, /--times/);
  assert.match((parseTaskLoopCommand("/loop 5m --bogus 1 x") as { message: string }).message, /Unknown option/);
  const budget = parseTaskLoopCommand("/loop 1m --tokens 5000 --budget $0.50 poll");
  assert.deepEqual(budget.ok && budget.command.budget, { tokens: 5000, costUsd: 0.5 });
  assert.equal(parseTaskLoopCommand("/looper 5m x"), null);
  assert.equal(parseTaskLoopCommand("hello /loop 5m x"), null);
});

test("/heartbeat has default bounds and prompt, and validates min <= max", () => {
  const parsed = parseTaskLoopCommand("/heartbeat");
  assert.ok(parsed?.ok);
  assert.equal(parsed.command.kind, "heartbeat");
  assert.equal(parsed.command.prompt, HEARTBEAT_DEFAULT_PROMPT);
  assert.deepEqual(parsed.command.kind === "heartbeat" && parsed.command.bounds, { minMs: 60_000, maxMs: 3_600_000 });
  const custom = parseTaskLoopCommand("/heartbeat --min 30s --max 10m watch CI");
  assert.deepEqual(custom?.ok && custom.command.kind === "heartbeat" && custom.command.bounds, { minMs: 30_000, maxMs: 600_000 });
  assert.match((parseTaskLoopCommand("/heartbeat --min 1h --max 1m x") as { message: string }).message, /--min/);
  assert.match((parseTaskLoopCommand("/loop 1m --min 1m x") as { message: string }).message, /only for \/heartbeat/);
});

test("/ralph needs a quoted check command and a prompt; defaults to 5 iterations", () => {
  const parsed = parseTaskLoopCommand('/ralph --check "node --test test/" --times 4 fix the failing test');
  assert.deepEqual(parsed, {
    ok: true,
    name: "ralph",
    command: {
      kind: "ralph",
      check: { command: "node --test test/", timeoutMs: 600_000 },
      prompt: "fix the failing test",
      maxIterations: 4,
    },
  });
  const single = parseTaskLoopCommand("/ralph --check 'npm test' fix it");
  assert.equal(single?.ok && single.command.kind === "ralph" && single.command.maxIterations, 5);
  assert.match((parseTaskLoopCommand("/ralph fix it") as { message: string }).message, /needs a check command/);
  assert.match((parseTaskLoopCommand('/ralph --check "npm test"') as { message: string }).message, /needs a prompt/);
  assert.match((parseTaskLoopCommand('/ralph --check "npm test" --times 51 x') as { message: string }).message, /1 to 50/);
  assert.match((parseTaskLoopCommand('/ralph --check "a" --timeout 5s x') as { message: string }).message, /--timeout/);
  const escaped = parseTaskLoopCommand('/ralph --check "grep \\"x\\" a.txt" go');
  assert.equal(escaped?.ok && escaped.command.kind === "ralph" && escaped.command.check.command, 'grep "x" a.txt');
});

test("heartbeat replies: the last Next check-in line wins, done ends, delays are clamped", () => {
  assert.deepEqual(parseHeartbeatReply("Working.\nNext check-in: 5m\nmore\n**Next check-in: 20m**"), { done: false, delayMs: 1_200_000 });
  assert.deepEqual(parseHeartbeatReply("All good.\nHeartbeat done."), { done: true });
  assert.deepEqual(parseHeartbeatReply("no marker"), { done: false, delayMs: null });
  const bounds = { minMs: 60_000, maxMs: 600_000 };
  assert.equal(resolveHeartbeatDelay({ done: false, delayMs: 5_000 }, bounds), 60_000);
  assert.equal(resolveHeartbeatDelay({ done: false, delayMs: 7_200_000 }, bounds), 600_000);
  assert.equal(resolveHeartbeatDelay({ done: false, delayMs: null }, bounds), 300_000);
  assert.equal(resolveHeartbeatDelay(null, bounds), 60_000);
  const prompt = buildHeartbeatPrompt({ prompt: "check CI", iteration: 3, now: Date.UTC(2026, 8, 26, 10), bounds });
  assert.match(prompt, /<heartbeat iteration="3" time="2026-09-26T10:00:00.000Z">/);
  assert.match(prompt, /between 1m and 10m/);
});

test("usage limits are recognised from codes and error text", () => {
  assert.equal(isUsageLimitFailure({ code: "model_rate_limited" }), true);
  assert.equal(isUsageLimitFailure({ error: "429 Too Many Requests" }), true);
  assert.equal(isUsageLimitFailure({ error: "You exceeded your current quota" }), true);
  assert.equal(isUsageLimitFailure({ error: "Insufficient balance" }), true);
  assert.equal(isUsageLimitFailure({ error: "Cannot read property of undefined" }), false);
  assert.equal(isUsageLimitFailure({}), false);
});

test("the Ralph follow-up names the command, exit code and output tail", () => {
  const text = buildRalphFollowUp({ command: "npm test", exitCode: 1, timedOut: false, output: "x".repeat(5000) + "END", iteration: 2, maxIterations: 5 });
  assert.match(text, /^The check failed \(iteration 2 of 5\)\.\nCommand: npm test\nExit code: 1\nLast output:\n/);
  assert.ok(text.includes("END"));
  assert.ok(!text.includes("x".repeat(4100)));
});

test("/ralph takes 1-4 named verification stages (specs/task-loops.md, Named verification stages)", () => {
  const parsed = parseTaskLoopCommand('/ralph --check "lint: pnpm lint" --check "test: pnpm test" --check "smoke: ./smoke.sh" make it pass');
  assert.ok(parsed?.ok);
  const check = (parsed.command as Extract<typeof parsed.command, { kind: "ralph" }>).check;
  assert.deepEqual(check.stages, [
    { name: "lint", command: "pnpm lint" },
    { name: "test", command: "pnpm test" },
    { name: "smoke", command: "./smoke.sh" },
  ]);
  assert.equal(check.command, "lint: pnpm lint · test: pnpm test · smoke: ./smoke.sh");
  // One unnamed check is the plain single check, as before; an env prefix is not a stage name.
  const single = parseTaskLoopCommand('/ralph --check "FOO=1 npm test" fix');
  assert.ok(single?.ok);
  assert.deepEqual((single.command as Extract<typeof single.command, { kind: "ralph" }>).check, { command: "FOO=1 npm test", timeoutMs: 600_000 });
  const unnamed = parseTaskLoopCommand('/ralph --check "npm run lint" --check "npm test" fix');
  assert.ok(unnamed?.ok);
  assert.deepEqual(
    (unnamed.command as Extract<typeof unnamed.command, { kind: "ralph" }>).check.stages?.map((stage) => stage.name),
    ["check 1", "check 2"],
  );
  assert.match((parseTaskLoopCommand('/ralph --check "a: x" --check "a: y" fix') as { message: string }).message, /its own name/);
  assert.match(
    (parseTaskLoopCommand("/ralph --check a --check b --check c --check d --check e fix") as { message: string }).message,
    /at most 4 checks/,
  );
  assert.match(
    buildRalphFollowUp({
      command: "pnpm test",
      exitCode: 1,
      timedOut: false,
      output: "boom",
      iteration: 1,
      maxIterations: 3,
      stage: {
        name: "test",
        results: [
          { name: "lint", status: "passed" },
          { name: "test", status: "failed", exitCode: 1 },
          { name: "smoke", status: "not-run" },
        ],
      },
    }),
    /^The test stage failed \(iteration 1 of 3\)\.\nStages: lint passed, test failed, smoke not run\./u,
  );
});
