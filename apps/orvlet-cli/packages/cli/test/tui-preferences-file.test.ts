// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/tui-preferences-file.test.ts
// specs/tui.md: `~/.orvlet/cli/tui.json` in an isolated home (defaults, invalid files kept, writes
// that keep other keys), the preference commands through the command center, their refusal outside
// the TUI, and the resume picker (`--all`, `--sort created`).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createCommandCenter } from "../src/command-center/create.ts";
import { buildSessionSelection, parseResumePickerArgs } from "../src/command-center/selections.ts";
import { formatSlashCommandHelp, parseSlashCommand } from "../src/command-center/slash-commands.ts";
import {
  routesToPromptCommandCenter,
  runPromptCommandCenterCommand,
} from "../src/prompt-command-center.ts";
import {
  readTuiPreferences,
  resolveTuiPreferencesPath,
  updateTuiPreferences,
} from "../src/tui-preferences/file.ts";

const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
});

async function isolatedPath(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "orvlet-tui-prefs-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  return resolveTuiPreferencesPath({ HOME: home });
}

function center(extra: Record<string, unknown>) {
  const submit = createCommandCenter({
    getApp: async () =>
      ({
        sessionId: "s",
        traceId: "t",
        submitPrompt: async () => ({ response: "model" }),
      }) as never,
    resumeApp: async () => {
      throw new Error("not used");
    },
    ...extra,
  } as never);
  return async (text: string) =>
    (await submit({ text } as never, {} as never)) as {
      response?: string;
      tuiPreferences?: Record<string, unknown>;
      selection?: {
        items: Array<{ command: string; meta?: string }>;
        title: string;
        emptyMessage: string;
      };
    };
}

test("a missing file means defaults; an invalid file is reported and never overwritten", async () => {
  const path = await isolatedPath();
  assert.deepEqual(await readTuiPreferences(path), { status: "missing" });
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, "{ nope");
  const invalid = await readTuiPreferences(path);
  assert.equal(invalid.status, "invalid");
  assert.match(
    invalid.status === "invalid" ? invalid.problem : "",
    /tui\.json is invalid \(not JSON\); using defaults/u,
  );
  await assert.rejects(updateTuiPreferences(path, { vimMode: true }), /Fix or remove/u);
  assert.equal(await readFile(path, "utf8"), "{ nope");
  await writeFile(path, JSON.stringify({ statusLine: ["model", "model"] }));
  const duplicate = await readTuiPreferences(path);
  assert.match(duplicate.status === "invalid" ? duplicate.problem : "", /statusLine/u);
  await writeFile(path, JSON.stringify({ syntaxTheme: "neon" }));
  assert.equal((await readTuiPreferences(path)).status, "invalid");
  for (const terminalTitle of [["model", "model"], ["prompt"], "workspace"]) {
    const original = JSON.stringify({ terminalTitle });
    await writeFile(path, original);
    assert.equal((await readTuiPreferences(path)).status, "invalid");
    await assert.rejects(updateTuiPreferences(path, { terminalTitle: [] }), /Fix or remove/u);
    assert.equal(await readFile(path, "utf8"), original);
  }
});

test("writes change one key and keep the others", async () => {
  const path = await isolatedPath();
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(
    path,
    JSON.stringify({
      keymap: { clearDraft: ["ctrl+k"] },
      futureKey: { a: 1 },
      notifications: { when: "always" },
    }),
  );
  await updateTuiPreferences(path, { vimMode: true });
  await updateTuiPreferences(path, { notifications: { method: "bell" } });
  const stored = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(stored, {
    keymap: { clearDraft: ["ctrl+k"] },
    futureKey: { a: 1 },
    notifications: { when: "always", method: "bell" },
    version: 1,
    vimMode: true,
  });
  assert.equal((await stat(path)).mode & 0o077, 0);
  const read = await readTuiPreferences(path);
  assert.deepEqual(read.status === "ok" ? read.preferences : undefined, {
    vimMode: true,
    keymap: { clearDraft: ["ctrl+k"] },
    notifications: { when: "always", method: "bell" },
  });
});

test("preference commands save and return the change in the TUI", async () => {
  const path = await isolatedPath();
  const submit = center({ tuiPreferencesPath: path });
  const statusLine = await submit("/statusline model mode cost branch");
  assert.deepEqual(statusLine.tuiPreferences, { statusLine: ["model", "mode", "cost", "branch"] });
  assert.match(
    (await submit("/statusline")).response ?? "",
    /Status line: model mode cost branch/u,
  );
  assert.match(
    (await submit("/statusline model rocket")).response ?? "",
    /Unknown status line item: rocket/u,
  );
  assert.deepEqual((await submit("/statusline default")).tuiPreferences, {
    statusLine: ["model", "effort"],
    statusLineScript: null,
  });

  assert.deepEqual((await submit("/vim on")).tuiPreferences, { vimMode: true });
  assert.match((await submit("/vim")).response ?? "", /Vim mode is on/u);
  assert.equal((await submit("/vim maybe")).response, "Usage: /vim [on|off]");

  const picker = await submit("/theme");
  assert.equal(picker.selection?.title, "Syntax Theme");
  assert.ok(picker.selection?.items.some((item) => item.command === "/theme dracula"));
  assert.deepEqual((await submit("/theme dracula")).tuiPreferences, { syntaxTheme: "dracula" });
  const again = await submit("/theme");
  assert.equal(
    again.selection?.items.find((item) => item.command === "/theme dracula")?.meta,
    "current",
  );
  assert.match((await submit("/theme neon")).response ?? "", /Unknown theme/u);

  assert.deepEqual((await submit("/notifications osc9")).tuiPreferences, {
    notifications: { method: "osc9" },
  });
  assert.match((await submit("/notifications loud")).response ?? "", /Usage/u);

  const stored = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(stored, {
    version: 1,
    statusLine: ["model", "effort"],
    statusLineScript: null,
    vimMode: true,
    syntaxTheme: "dracula",
    notifications: { method: "osc9" },
  });
});

test("outside the TUI the preference commands only explain themselves", async () => {
  const submit = center({});
  for (const command of [
    "/vim on",
    "/theme",
    "/statusline mode",
    "/title",
    "/title model",
    "/notifications bell",
  ]) {
    const parsed = parseSlashCommand(command);
    assert.ok(parsed);
    assert.equal(
      await routesToPromptCommandCenter(parsed, {}),
      true,
      `${command} must bypass the model in headless runs`,
    );
    const result = await submit(command);
    assert.equal(result.response, "This command is only available in the terminal UI.");
    assert.equal(result.tuiPreferences, undefined);
  }
  assert.equal((parseSlashCommand("/theme nord") as { name?: string }).name, "theme");
  assert.match(formatSlashCommandHelp(), /\/statusline \[items\.\.\.\|default\]/u);
  assert.match(formatSlashCommandHelp(), /\/title \[items\.\.\.\|off\|default\]/u);
});

test("headless title commands produce the TUI-only response without calling the app model", async () => {
  for (const command of ["/title", "/title workspace status", "/title off"]) {
    const output: string[] = [];
    const errors: string[] = [];
    let modelCalls = 0;
    const code = await runPromptCommandCenterCommand(
      {
        stdout: {
          write: (value: string) => {
            output.push(value);
          },
        },
        stderr: {
          write: (value: string) => {
            errors.push(value);
          },
        },
      } as never,
      {} as never,
      {
        sessionId: "fixture-title-headless",
        submitPrompt: async () => {
          modelCalls += 1;
          throw new Error("title must not dispatch to a model");
        },
      } as never,
      command,
      undefined,
      undefined,
      new AbortController().signal,
      {},
    );
    assert.equal(code, 0);
    assert.equal(modelCalls, 0);
    assert.deepEqual(output, ["This command is only available in the terminal UI.\n"]);
    assert.deepEqual(errors, []);
  }
});

test("terminal title picker, field order, off and default persist without changing unrelated settings", async () => {
  const path = await isolatedPath();
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify({ syntaxTheme: "nord", futureKey: { keep: true } }));
  const submit = center({ tuiPreferencesPath: path });
  const picker = await submit("/title");
  assert.equal(picker.selection?.title, "Terminal Title");
  assert.equal(
    picker.selection?.items.find((item) => item.command === "/title off")?.meta,
    "current",
  );
  assert.ok(
    picker.selection?.items.some((item) => item.command === "/title workspace model status"),
  );
  assert.match(
    picker.response ?? "",
    /other terminals and tmux\/screen keep their existing title/u,
  );
  assert.deepEqual((await submit("/title status workspace")).tuiPreferences, {
    terminalTitle: ["status", "workspace"],
  });
  // Recreate the command center to demonstrate that current selection comes from disk.
  const resumed = center({ tuiPreferencesPath: path });
  const again = await resumed("/title");
  assert.equal(
    again.selection?.items.find((item) => item.command === "/title status workspace")?.meta,
    "current",
  );
  const beforeInvalid = await readFile(path, "utf8");
  for (const command of ["/title prompt", "/title status status", "/title off model"]) {
    assert.equal((await resumed(command)).tuiPreferences, undefined);
    assert.equal(await readFile(path, "utf8"), beforeInvalid);
  }
  assert.deepEqual((await resumed("/title off")).tuiPreferences, { terminalTitle: [] });
  assert.match(
    (await resumed("/title MODEL")).response ?? "",
    /does not support restorable titles; its title is unchanged/u,
  );
  assert.match(
    (await center({ tuiPreferencesPath: path, tuiTerminalTitleSupported: true })("/title model"))
      .response ?? "",
    /current terminal supports restorable title updates/u,
  );
  assert.deepEqual((await resumed("/title default")).tuiPreferences, { terminalTitle: [] });
  const stored = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(stored, {
    syntaxTheme: "nord",
    futureKey: { keep: true },
    version: 1,
    terminalTitle: [],
  });
  assert.deepEqual(await readTuiPreferences(path), {
    status: "ok",
    raw: stored,
    preferences: { syntaxTheme: "nord", terminalTitle: [] },
  });
});

test("the resume picker: current directory or all, sorted by update or creation", async () => {
  assert.deepEqual(parseResumePickerArgs(""), { all: false, sort: "updated" });
  assert.deepEqual(parseResumePickerArgs("--all --sort created"), { all: true, sort: "created" });
  assert.equal(parseResumePickerArgs("sess_123"), undefined);
  assert.equal(parseResumePickerArgs("--sort sideways"), undefined);

  const sessions = [
    { id: "sess_old", title: "Old", directory: "/work/a", createdAt: 1_000, updatedAt: 9_000 },
    { id: "sess_new", title: "New", directory: "/work/b", createdAt: 5_000, updatedAt: 6_000 },
  ];
  const byUpdate = buildSessionSelection(sessions);
  assert.deepEqual(
    byUpdate.items.map((item) => item.id),
    ["sess_old", "sess_new"],
  );
  assert.match(
    byUpdate.items[0]?.meta ?? "",
    /^updated 1970-01-01 00:00 · created 1970-01-01 00:00 \| root$/u,
  );
  assert.ok(byUpdate.items[0]?.keywords?.includes("sess_old"));
  const byCreation = buildSessionSelection(sessions, { all: true, sort: "created" });
  assert.deepEqual(
    byCreation.items.map((item) => item.id),
    ["sess_new", "sess_old"],
  );
  assert.equal(byCreation.emptyMessage, "No saved sessions found.");

  let listed: unknown;
  const submit = center({
    listSessions: async (options: unknown) => {
      listed = options;
      return sessions;
    },
  });
  const picker = await submit("/resume --all --sort created");
  assert.deepEqual(listed, { all: true });
  assert.deepEqual(
    picker.selection?.items.map((item) => item.command),
    ["/resume sess_new", "/resume sess_old"],
  );
});

test("status scripts require explicit exact JSON argv; roundtrip, disable and invalid saves preserve other preferences", async () => {
  const path = await isolatedPath();
  const submit = center({ tuiPreferencesPath: path });
  await updateTuiPreferences(path, { terminalTitle: ["model"], statusLine: ["branch"] });
  const argv = ["/Path With Spaces/Node", "/Status Script.mjs", "Mixed Case", "", "$(literal)"];
  const saved = await submit(`/statusline script ${JSON.stringify(argv)}`);
  assert.deepEqual(saved.tuiPreferences, { statusLineScript: argv });
  assert.match(saved.response ?? "", /trusted local code/u);
  const restarted = await readTuiPreferences(path);
  assert.equal(restarted.status, "ok");
  if (restarted.status === "ok") assert.deepEqual(restarted.preferences.statusLineScript, argv);
  const before = await readFile(path, "utf8");
  for (const invalid of [
    '"shell command"',
    "[]",
    '[""]',
    '["node",1]',
    '["node","\\u0000"]',
    "[not-json]",
    JSON.stringify(Array(33).fill("a")),
  ]) {
    assert.equal((await submit(`/statusline script ${invalid}`)).tuiPreferences, undefined);
    assert.equal(await readFile(path, "utf8"), before);
  }
  assert.match((await submit("/statusline script")).response ?? "", /Path With Spaces/u);
  assert.deepEqual((await submit("/statusline script off")).tuiPreferences, {
    statusLineScript: null,
  });
  await submit(`/statusline script ${JSON.stringify(argv)}`);
  assert.deepEqual((await submit("/statusline default")).tuiPreferences, {
    statusLine: ["model", "effort"],
    statusLineScript: null,
  });
  const stored = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(stored.terminalTitle, ["model"]);
  assert.equal(stored.statusLineScript, null);
  assert.match(
    (await center({})(`/statusline script ${JSON.stringify(argv)}`)).response ?? "",
    /only available in the terminal UI/u,
  );
});
