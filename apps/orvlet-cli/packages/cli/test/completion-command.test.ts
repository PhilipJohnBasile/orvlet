// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/completion-command.test.ts
// `orvlet completion` (specs/cli-shell-completions.md): the local script is printed without runtime setup.
import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { isLightCommandInvocation } from "../src/mcp-serve/invocation.ts";
import { runCompletionCommand } from "../src/completion-command.ts";
import { runLightCommand } from "../src/light-commands.ts";

function capture() {
  let value = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      value += chunk.toString();
      callback();
    },
  });
  return { stream, text: () => value };
}

test("prints static completion scripts for Bash, Zsh and Fish", () => {
  const cases = [
    {
      shell: "bash",
      marker: "complete -F _orvlet orvlet",
      nestedMarker: "candidates='--cwd -- --help'",
    },
    {
      shell: "zsh",
      marker: "compdef _orvlet orvlet",
      nestedMarker: "candidates='--cwd -- --help'",
    },
    {
      shell: "fish",
      marker: "complete -c orvlet",
      nestedMarker:
        "__fish_seen_subcommand_from execpolicy; and __fish_seen_subcommand_from check' -a '--'",
    },
  ];
  for (const { shell, marker, nestedMarker } of cases) {
    const stdout = capture();
    const stderr = capture();
    assert.equal(
      runCompletionCommand({ argv: [shell], stdout: stdout.stream, stderr: stderr.stream }),
      0,
    );
    assert.ok(stdout.text().includes(marker), `${shell} registration`);
    assert.ok(stdout.text().includes(nestedMarker), `${shell} execpolicy check completion`);
    assert.ok(stdout.text().includes("acp agent api app-server attach commands completion"), `${shell} commands`);
    assert.ok(stdout.text().includes("execpolicy"), `${shell} execpolicy command`);
    assert.ok(stdout.text().includes("review routines rpc runner sandbox send serve"), `${shell} sandbox command`);
    assert.ok(stdout.text().includes("read-only workspace-write"), `${shell} sandbox modes`);
    assert.ok(stdout.text().includes("build edit plan yolo"), `${shell} mode values`);
    assert.equal(stderr.text(), "");
  }
});

test("help is successful and invalid shell names fail without a partial script", () => {
  const helpOut = capture();
  const helpErr = capture();
  assert.equal(
    runCompletionCommand({ argv: ["--help"], stdout: helpOut.stream, stderr: helpErr.stream }),
    0,
  );
  assert.match(helpOut.text(), /Usage: orvlet completion <bash\|zsh\|fish>/u);
  assert.equal(helpErr.text(), "");

  const badOut = capture();
  const badErr = capture();
  assert.equal(
    runCompletionCommand({ argv: ["powershell"], stdout: badOut.stream, stderr: badErr.stream }),
    1,
  );
  assert.equal(badOut.text(), "");
  assert.match(badErr.text(), /Unsupported shell: powershell/u);
  assert.match(badErr.text(), /Usage:/u);

  const extraOut = capture();
  const extraErr = capture();
  assert.equal(
    runCompletionCommand({
      argv: ["bash", "unexpected"],
      stdout: extraOut.stream,
      stderr: extraErr.stream,
    }),
    1,
  );
  assert.equal(extraOut.text(), "");
  assert.match(extraErr.text(), /Expected one shell name/u);

  const missingOut = capture();
  const missingErr = capture();
  assert.equal(
    runCompletionCommand({ argv: [], stdout: missingOut.stream, stderr: missingErr.stream }),
    1,
  );
  assert.equal(missingOut.text(), "");
  assert.match(missingErr.text(), /A shell name is required/u);
});

test("completion uses the lightweight CLI route before cwd or runtime setup", async () => {
  assert.equal(isLightCommandInvocation(["completion", "fish"]), true);
  const stdout = capture();
  const stderr = capture();
  const code = await runLightCommand({
    argv: ["completion", "fish"],
    stdin: Readable.from([]),
    stdout: stdout.stream,
    stderr: stderr.stream,
    env: {},
    cwd: () => {
      throw new Error("completion must not resolve cwd");
    },
    version: "test",
  });
  assert.equal(code, 0);
  assert.ok(stdout.text().includes("complete -c orvlet"));
  assert.equal(stderr.text(), "");
});
