// Run with: pnpm exec tsx --test tests/task-walkthrough.test.ts
// specs/task-walkthrough.md: command tagging, exit codes, claims and evidence, scope, changes,
// screenshots.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTaskWalkthrough,
  extractWalkthroughClaims,
  finalAnswerText,
  inferWalkthroughOutcome,
  matchWalkthroughClaims,
  pipedWalkthroughTags,
  parseWalkthroughExitCode,
  selectWalkthroughScopeStart,
  tagWalkthroughCommand,
  type WalkthroughCommand,
} from "../packages/shared/src/task-walkthrough.ts";
import type { OrvletPersistedMessage, OrvletPersistedToolCall } from "../packages/shared/src/orvlet-task-types-core.ts";

function bash(command: string, result: { status?: OrvletPersistedToolCall["status"]; output?: string; error?: string } = {}): OrvletPersistedToolCall {
  return {
    toolName: "Bash",
    kind: "Bash",
    status: result.status ?? "completed",
    input: { command, description: "Run it" },
    ...(result.output !== undefined ? { output: result.output } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
  };
}

function user(content: string, turnIndex = 1): OrvletPersistedMessage {
  return { role: "user", content, timestamp: 1, turnIndex };
}

function assistant(content: string, tools: OrvletPersistedToolCall[] = [], turnIndex = 1): OrvletPersistedMessage {
  return {
    role: "assistant",
    content,
    timestamp: 2,
    turnIndex,
    tools,
    parts: [...tools.map((_, toolIndex) => ({ type: "tool-call" as const, toolIndex })), { type: "content" as const, content }],
  };
}

test("tags package scripts, wrappers and segments", () => {
  assert.deepEqual(tagWalkthroughCommand("pnpm test"), ["test"]);
  assert.deepEqual(tagWalkthroughCommand("npm run test:unit -- --watch=false"), ["test"]);
  assert.deepEqual(tagWalkthroughCommand("pnpm --filter @app/ui run lint"), ["lint"]);
  assert.deepEqual(tagWalkthroughCommand("cd packages/ui && CI=1 pnpm exec vitest run"), ["test"]);
  assert.deepEqual(tagWalkthroughCommand("npx tsc --noEmit && npx eslint . && npm run build"), ["lint", "typecheck", "build"]);
  assert.deepEqual(tagWalkthroughCommand("python3 -m pytest -q"), ["test"]);
  assert.deepEqual(tagWalkthroughCommand("uv run pytest tests/"), ["test"]);
  assert.deepEqual(tagWalkthroughCommand("go test ./... && go vet ./..."), ["test", "lint"]);
  assert.deepEqual(tagWalkthroughCommand("cargo clippy -- -D warnings; cargo build --release"), ["lint", "build"]);
  assert.deepEqual(tagWalkthroughCommand("node --test test/*.test.js"), ["test"]);
  assert.deepEqual(tagWalkthroughCommand("make"), ["build"]);
  assert.deepEqual(tagWalkthroughCommand("make test"), ["test"]);
  assert.deepEqual(tagWalkthroughCommand("xcodebuild -scheme App test"), ["test"]);
  assert.deepEqual(tagWalkthroughCommand("xcodebuild -scheme App"), ["build"]);
  assert.deepEqual(tagWalkthroughCommand("timeout 60 npm test"), ["test"]);
});

test("does not tag lookalikes", () => {
  assert.deepEqual(tagWalkthroughCommand("tsc --init"), []);
  assert.deepEqual(tagWalkthroughCommand("grep -rn test src"), []);
  assert.deepEqual(tagWalkthroughCommand("cat test/output.txt"), []);
  assert.deepEqual(tagWalkthroughCommand("pnpm install"), []);
  assert.deepEqual(tagWalkthroughCommand("git commit -m 'fix tests'"), []);
  assert.deepEqual(tagWalkthroughCommand("ls tests"), []);
});

test("parses the runtime's exit-code line", () => {
  assert.equal(parseWalkthroughExitCode("Exit code 1\nFAIL"), 1);
  assert.equal(parseWalkthroughExitCode("  Exit code 127"), 127);
  assert.equal(parseWalkthroughExitCode("ok\nExit code 1"), undefined);
  assert.equal(parseWalkthroughExitCode(undefined), undefined);
});

test("extracts positive claims and ignores negated or hedged ones", () => {
  const tags = (text: string) => extractWalkthroughClaims(text).map((claim) => claim.tag);
  assert.deepEqual(tags("All tests pass."), ["test"]);
  assert.deepEqual(tags("Fixed the failing test and now all tests pass."), ["test"]);
  assert.deepEqual(tags("Lint and tests pass."), ["test", "lint"]);
  assert.deepEqual(tags("The build succeeds and there are no type errors."), ["typecheck", "build"]);
  assert.deepEqual(tags("12 passed, 0 failed — the test suite is green."), ["test"]);
  assert.deepEqual(tags("Lint is clean."), ["lint"]);
  assert.deepEqual(tags("Tests fail on main."), []);
  assert.deepEqual(tags("I could not run the tests."), []);
  assert.deepEqual(tags("The tests should pass now."), []);
  assert.deepEqual(tags("Do the tests pass?"), []);
  assert.deepEqual(tags("I didn't run lint."), []);
  assert.deepEqual(tags("Run `pnpm test` to verify the tests pass."), []);
  assert.deepEqual(tags("```\nAll tests pass\n```"), []);
});

test("matches claims to the last command of the same tag", () => {
  const commands: WalkthroughCommand[] = [
    { index: 1, command: "pnpm test", status: "failed", exitCode: 1, tags: ["test"], outcome: "failed" },
    { index: 2, command: "pnpm test", status: "passed", exitCode: 0, tags: ["test"], outcome: "passed" },
    { index: 3, command: "pnpm build", status: "failed", exitCode: 2, tags: ["build"], outcome: "failed" },
    { index: 4, command: "pnpm test | tail", status: "passed", exitCode: 0, tags: ["test"], outcome: "unknown", piped: true },
  ];
  const claims = matchWalkthroughClaims(
    [
      { tag: "test", sentence: "Tests pass." },
      { tag: "build", sentence: "It builds." },
      { tag: "lint", sentence: "Lint is clean." },
    ],
    commands,
  );
  assert.deepEqual(
    claims.map((claim) => [claim.tag, claim.verdict, claim.commandIndex]),
    [
      ["test", "verified", 2],
      ["build", "contradicted", 3],
      ["lint", "no-evidence", undefined],
    ],
  );
});

test("builds the last turn: failing then passing test, a claim without evidence", () => {
  const messages: OrvletPersistedMessage[] = [
    user("Earlier request"),
    assistant("Done earlier.", [bash("npm run lint")]),
    user("Fix the failing test", 2),
    assistant(
      "Fixed the bug. All tests pass and lint is clean.",
      [
        bash("npm test", { status: "failed", error: "Exit code 1\nnot ok 1 - adds" }),
        {
          toolName: "Edit",
          status: "completed",
          input: { file_path: "/repo/src/math.js", old_string: "a - b", new_string: "a + b" },
          raw: { display: { kind: "file_diff", filePath: "/repo/src/math.js", additions: 1, deletions: 1, structuredPatch: [] } },
        },
        bash("npm test", { output: "ok 1 - adds" }),
      ],
      2,
    ),
  ];
  const walkthrough = buildTaskWalkthrough({ taskId: "t1", scope: "last-turn", messages, now: 5 });
  assert.equal(walkthrough.turnCount, 1);
  assert.deepEqual(
    walkthrough.commands.map((command) => [command.command, command.status, command.exitCode, command.tags]),
    [
      ["npm test", "failed", 1, ["test"]],
      ["npm test", "passed", 0, ["test"]],
    ],
  );
  assert.deepEqual(walkthrough.changes?.files.map((file) => [file.path, file.added, file.removed]), [["/repo/src/math.js", 1, 1]]);
  assert.deepEqual(walkthrough.checks.find((check) => check.tag === "test"), { tag: "test", runs: 2, passed: 1, failed: 1, unknown: 0, last: "passed" });
  assert.deepEqual(
    walkthrough.claims.map((claim) => [claim.tag, claim.verdict]),
    [
      ["test", "verified"],
      ["lint", "no-evidence"],
    ],
  );
  const whole = buildTaskWalkthrough({ taskId: "t1", scope: "task", messages });
  assert.equal(whole.turnCount, 2);
  assert.equal(whole.commands.length, 3);
  assert.equal(whole.claims.find((claim) => claim.tag === "lint")?.verdict, "verified");
});

test("edits inside the task's scratch folder are not counted as changed files (row 1681)", () => {
  const scratchWrite: OrvletPersistedToolCall = { toolName: "Write", status: "completed", input: { file_path: "/data/task-scratch/v1/w/t/notes.md", content: "a\n" } };
  const messages: OrvletPersistedMessage[] = [
    user("plan"),
    assistant("Working", [
      scratchWrite,
      { toolName: "Write", status: "completed", input: { file_path: "/data/task-scratch/v1/w/t-other/x.md", content: "a\n" } },
      { toolName: "Write", status: "completed", input: { file_path: "/repo/src/a.ts", content: "a\n" } },
    ]),
  ];
  const walkthrough = buildTaskWalkthrough({ taskId: "t", scope: "task", messages, scratchDirs: ["/data/task-scratch/v1/w/t/"] });
  assert.deepEqual(walkthrough.changes?.files.map((file) => file.path), ["/data/task-scratch/v1/w/t-other/x.md", "/repo/src/a.ts"]);
  const onlyScratch = buildTaskWalkthrough({ taskId: "t", scope: "task", messages: [user("plan"), assistant("w", [scratchWrite])], scratchDirs: ["/data/task-scratch/v1/w/t"] });
  assert.equal(onlyScratch.changes, null);
});

test("statuses: interrupted, background, running, computed changes without a display", () => {
  const messages: OrvletPersistedMessage[] = [
    user("go"),
    assistant("Working", [
      bash("pnpm test", { status: "stopped" }),
      { toolName: "Bash", input: { command: "pnpm dev", run_in_background: true }, status: "completed", output: "started" },
      { toolName: "Bash", input: { command: "pnpm build" } },
      { toolName: "Write", status: "completed", input: { file_path: "/r/a.txt", content: "one\ntwo\n" } },
      { toolName: "Edit", status: "failed", input: { file_path: "/r/b.txt", old_string: "x", new_string: "y" } },
    ]),
  ];
  const walkthrough = buildTaskWalkthrough({ taskId: "t", scope: "task", messages, inProgress: true });
  assert.deepEqual(walkthrough.commands.map((command) => command.status), ["interrupted", "background", "running"]);
  assert.deepEqual(walkthrough.changes?.files.map((file) => [file.path, file.added, file.removed]), [["/r/a.txt", 2, 0]]);
  assert.equal(walkthrough.claims.length, 0);
  assert.equal(walkthrough.failedToolCallCount, 1);
});

test("keeps the final browser screenshot within bounds", () => {
  const image = (source?: string, size = 10) => ({
    toolName: "mcp__node_repl__js",
    status: "completed" as const,
    input: source ? { source } : { code: "screenshot()" },
    raw: { display: { kind: "node_repl_images", images: [{ base64: "A".repeat(size), mimeType: "image/png" }], ...(source ? { source } : {}) } },
  });
  const messages: OrvletPersistedMessage[] = [user("look"), assistant("Here.", [image(), image("browser_turn_end"), image()])];
  const walkthrough = buildTaskWalkthrough({ taskId: "t", scope: "last-turn", messages });
  assert.equal(walkthrough.screenshots.length, 1);
  assert.equal(walkthrough.screenshots[0]?.source, "browser-turn-end");
  const large = buildTaskWalkthrough({ taskId: "t", scope: "last-turn", messages: [user("x"), assistant("y", [image(undefined, 500 * 1024)])] });
  assert.equal(large.screenshots[0]?.data, undefined);
});

test("final answer is the text after the last tool call; scope starts at the last real user message", () => {
  const message: OrvletPersistedMessage = {
    role: "assistant",
    content: "Let me run tests. Tests pass.",
    timestamp: 1,
    parts: [
      { type: "content", content: "Let me run tests." },
      { type: "tool-call", toolIndex: 0 },
      { type: "content", content: "Tests pass." },
    ],
  };
  assert.equal(finalAnswerText([message]), "Tests pass.");
  assert.equal(selectWalkthroughScopeStart([user("a"), message, user("b"), message], "last-turn"), 2);
  assert.equal(selectWalkthroughScopeStart([user("a"), message], "task"), 0);
  assert.equal(buildTaskWalkthrough({ taskId: "t", scope: "last-turn", messages: [] }).turnCount, 0);
});

test("a check piped into another command is judged by its output, not the pipe's exit code", () => {
  assert.deepEqual(pipedWalkthroughTags("npm test 2>&1 | head -50"), ["test"]);
  assert.deepEqual(pipedWalkthroughTags("set -o pipefail; npm test | tail"), []);
  assert.deepEqual(pipedWalkthroughTags("npm test || echo failed"), []);
  assert.deepEqual(pipedWalkthroughTags("git diff | cat && npm test"), []);
  assert.equal(inferWalkthroughOutcome("# tests 1\n# pass 0\n# fail 1\n"), "failed");
  assert.equal(inferWalkthroughOutcome("# tests 1\n# pass 1\n# fail 0\n"), "passed");
  assert.equal(inferWalkthroughOutcome("✖ adds (0.5ms)\nℹ tests 1\nℹ pass 0\nℹ fail 1\n"), "failed");
  assert.equal(inferWalkthroughOutcome("✔ adds (0.5ms)\nℹ tests 1\nℹ pass 1\nℹ fail 0\nℹ cancelled 0"), "passed");
  assert.equal(inferWalkthroughOutcome("Tests:       1 failed, 3 passed, 4 total"), "failed");
  assert.equal(inferWalkthroughOutcome("=== 12 passed in 0.3s ==="), "passed");
  assert.equal(inferWalkthroughOutcome("done"), undefined);
  const messages: OrvletPersistedMessage[] = [
    user("fix"),
    assistant("Done. All tests pass.", [
      bash("npm test 2>&1 | head -50", { output: "not ok 1 - adds\n# pass 0\n# fail 1" }),
      bash("npm test 2>&1 | tail -5", { output: "# pass 1\n# fail 0" }),
      bash("npm test | cat", { output: "nothing useful" }),
    ]),
  ];
  const walkthrough = buildTaskWalkthrough({ taskId: "t", scope: "last-turn", messages });
  assert.deepEqual(walkthrough.commands.map((command) => [command.status, command.outcome, command.piped]), [
    ["passed", "failed", true],
    ["passed", "passed", true],
    ["passed", "unknown", true],
  ]);
  assert.deepEqual(walkthrough.checks[0], { tag: "test", runs: 3, passed: 1, failed: 1, unknown: 1, last: "passed" });
  assert.deepEqual(walkthrough.claims.map((claim) => [claim.verdict, claim.commandIndex]), [["verified", 2]]);
});

test("files a shell command was seen to change count as file changes (names only)", () => {
  const discovered = {
    status: "ok",
    root: "/repo/",
    files: [
      { path: "src/app.ts", change: "modified" },
      { path: "src/added.ts", change: "added" },
      { path: "notes.tmp", change: "deleted" },
    ],
  };
  const shellDisplay = (value: unknown) => ({ display: { kind: "bash_output", output: "", truncated: false, fileObservations: { files: [], discovered: value } } });
  const messages: OrvletPersistedMessage[] = [
    user("Bump the version"),
    assistant("Done.", [
      { ...bash("sed -i '' s/1/2/ src/app.ts"), raw: shellDisplay(discovered) },
      { ...bash("touch failed", { status: "failed", error: "Exit code 1" }), raw: shellDisplay({ status: "ok", root: "/repo", files: [{ path: "x.ts", change: "added" }] }) },
      { ...bash("true"), raw: shellDisplay({ status: "unavailable", reason: "r", files: [] }) },
    ]),
  ];
  const walkthrough = buildTaskWalkthrough({ taskId: "t1", scope: "last-turn", messages, now: 5 });
  assert.deepEqual(
    walkthrough.changes?.files.map((file) => [file.path, file.added, file.removed]).sort(),
    [["/repo/src/added.ts", 0, 0], ["/repo/src/app.ts", 0, 0]],
  );
});
