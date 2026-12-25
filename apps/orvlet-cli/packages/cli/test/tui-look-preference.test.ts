// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/tui-look-preference.test.ts
// specs/tui-retro-look.md: the `look` preference in `~/.orvlet/cli/tui.json`, `/look` through the
// command center, `--look` parsing, and the CLI handing the look and colour environment to the TUI
// (an explicit flag wins over the saved look without changing the file).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { parseGlobalArgs } from "../src/arguments.ts";
import { createCommandCenter } from "../src/command-center/create.ts";
import { formatSlashCommandHelp, parseSlashCommand } from "../src/command-center/slash-commands.ts";
import { globalOptions, normalizeLookOption } from "../src/run-options.ts";
import { runTuiCommand } from "../src/tui-command.ts";
import { readTuiPreferences, resolveTuiPreferencesPath } from "../src/tui-preferences/file.ts";

const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
});

async function isolatedHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "orvlet-tui-look-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  return home;
}

function center(path: string) {
  const submit = createCommandCenter({
    getApp: async () => ({ sessionId: "s", traceId: "t", submitPrompt: async () => ({ response: "model" }) }) as never,
    resumeApp: async () => {
      throw new Error("not used");
    },
    tuiPreferencesPath: path,
  } as never);
  return async (text: string) =>
    (await submit({ text } as never, {} as never)) as { response?: string; tuiPreferences?: Record<string, unknown> };
}

test("look is validated in tui.json; unknown names make the file invalid", async () => {
  const home = await isolatedHome();
  const path = resolveTuiPreferencesPath({ HOME: home });
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify({ look: "plain" }));
  const read = await readTuiPreferences(path);
  assert.equal(read.status, "ok");
  assert.equal(read.status === "ok" ? read.preferences.look : undefined, "plain");
  await writeFile(path, JSON.stringify({ look: "vaporwave" }));
  const invalid = await readTuiPreferences(path);
  assert.equal(invalid.status, "invalid");
  assert.match(invalid.status === "invalid" ? invalid.problem : "", /look/u);
});

test("/look shows the current look, saves a new one and refuses unknown names", async () => {
  const home = await isolatedHome();
  const path = resolveTuiPreferencesPath({ HOME: home });
  const submit = center(path);
  assert.equal((parseSlashCommand("/look plain") as { name?: string }).name, "look");
  assert.match((await submit("/look")).response ?? "", /Look: retro\. Choices: retro, classic, plain/u);
  const saved = await submit("/look classic");
  assert.deepEqual(saved.tuiPreferences, { look: "classic" });
  assert.equal(saved.response, "Look: classic.");
  assert.match((await submit("/look")).response ?? "", /Look: classic\./u);
  const unknown = await submit("/look neon");
  assert.match(unknown.response ?? "", /Unknown look\. Looks: retro, classic, plain\./u);
  assert.equal(unknown.tuiPreferences, undefined);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { version: 1, look: "classic" });
  assert.match(formatSlashCommandHelp(), /\/look \[retro\|classic\|plain\]/u);
});

test("--look accepts the three looks and rejects anything else", () => {
  for (const name of ["retro", "classic", "plain", "PLAIN"]) {
    const parsed = parseGlobalArgs(["--look", name]);
    const options = globalOptions(parsed.values, undefined, undefined as never, undefined as never, undefined, undefined);
    assert.equal(options.look, name.toLowerCase());
  }
  assert.throws(() => normalizeLookOption("neon"), /--look must be one of retro, classic, plain/u);
  const none = globalOptions(parseGlobalArgs([]).values, undefined, undefined as never, undefined as never, undefined, undefined);
  assert.equal(none.look, undefined);
});

async function capturedTuiOptions(input: { home: string; look?: "retro" | "classic" | "plain"; env?: Record<string, string> }) {
  const stream = Object.assign(new PassThrough(), { isTTY: false }) as unknown as NodeJS.WriteStream;
  let captured: Record<string, unknown> | undefined;
  const code = await runTuiCommand(
    { stdout: stream, stderr: stream, stdin: new PassThrough() as never } as never,
    { noColor: false, ...(input.look ? { look: input.look } : {}) } as never,
    {
      cwd: () => input.home,
      env: { HOME: input.home, ...input.env },
      skipUserConfig: true,
      runTui: async (options) => {
        // loadStartupOptions is not called: it would start the agent runtime. The TUI applies
        // `options.look` over the saved preference (tui-retro-look.test.tsx covers that).
        captured = options as unknown as Record<string, unknown>;
        return 0;
      },
    },
    "look-test",
  );
  assert.equal(code, 0);
  return { options: captured! };
}

test("the CLI hands the saved look, or the --look override, and the colour environment to the TUI", async () => {
  const home = await isolatedHome();
  const path = resolveTuiPreferencesPath({ HOME: home });
  const defaults = await capturedTuiOptions({ home, env: { TERM: "xterm-256color", COLORTERM: "truecolor", NO_COLOR: "1" } });
  assert.equal(defaults.options.look, undefined, "no saved look: the TUI default (retro) applies");
  assert.deepEqual(defaults.options.terminalEnv, { TERM: "xterm-256color", COLORTERM: "truecolor", NO_COLOR: "1" });

  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify({ look: "classic" }));
  const saved = await capturedTuiOptions({ home });
  assert.equal(saved.options.look, "classic");

  const flagged = await capturedTuiOptions({ home, look: "plain" });
  assert.equal(flagged.options.look, "plain");
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { look: "classic" }, "the flag is not saved");
});
