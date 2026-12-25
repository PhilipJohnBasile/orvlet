// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/config-command.row1756.test.ts
// Row 1756 (specs/tui-v537-cli-refresh.md): `/config` lists settings by category with search, applies the
// supported changes immediately and marks the ones that need a restart.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createCommandCenter } from "../src/command-center/create.ts";
import { CONFIG_SETTINGS, parseConfigValue, searchConfigSettings } from "../src/command-center/config-settings.ts";
import { readTuiPreferences } from "../src/tui-preferences/file.ts";

const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
});

type Item = { id: string; primary: string; secondary?: string; meta?: string; command: string };
type Reply = {
  response?: string;
  exitCode?: number;
  tuiPreferences?: Record<string, unknown>;
  selection?: { title: string; filterable?: boolean; items: Item[] };
};

async function harness() {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-config-command-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const tuiPath = join(dir, "tui.json");
  const configPath = join(dir, "config.json");
  const submit = createCommandCenter({
    getApp: async () => ({ sessionId: "s", traceId: "t", submitPrompt: async () => ({ response: "model" }) }) as never,
    getMode: () => "build",
    tuiPreferencesPath: tuiPath,
    userConfigPath: configPath,
    resumeApp: async () => {
      throw new Error("not used");
    },
  } as never);
  return { tuiPath, configPath, run: async (text: string) => (await submit({ text } as never, {} as never)) as Reply };
}

test("/config lists every setting by category in a filterable selection and marks restart-only ones", async () => {
  const { run } = await harness();
  const reply = await run("/config");
  assert.equal(reply.selection?.filterable, true, "the list is searchable in the selection");
  const items = reply.selection!.items;
  assert.equal(items.length, CONFIG_SETTINGS.length);
  const categories = new Set(items.map((item) => item.primary.split(" › ")[0]));
  assert.deepEqual([...categories], ["Editing", "Appearance", "Transcript", "Notifications", "History", "Status and title"]);
  const byId = Object.fromEntries(items.map((item) => [item.id, item]));
  assert.equal(byId["history.maxBytes"]!.meta, "restart required");
  assert.equal(byId["screenReader"]!.meta, "restart required");
  assert.equal(byId["vimMode"]!.meta, undefined, "an immediate setting is not marked");
  assert.equal(byId["vimMode"]!.secondary, "off");
  assert.equal(byId["statusLine"]!.secondary, "model effort (use /statusline)");
  const text = (await run("/config list")).response ?? "";
  assert.match(text, /^Editing:\n {2}vimMode = off/mu);
  assert.match(text, /history\.maxBytes = 0 \(restart required\)/u);
});

test("/config <words> searches key, label, category and description", async () => {
  const { run } = await harness();
  const scroll = await run("/config scroll");
  assert.deepEqual(scroll.selection!.items.map((item) => item.id), ["rawScrollback", "scrollSpeed"]);
  const history = await run("/config History");
  assert.deepEqual(history.selection!.items.map((item) => item.id), ["history.persistence", "history.maxBytes"]);
  assert.deepEqual(searchConfigSettings("output command").map((setting) => setting.key), ["commandOutput"]);
  const none = await run("/config nonsense words");
  assert.equal(none.exitCode, 1);
  assert.match(none.response ?? "", /No setting matches "nonsense words"\. Settings: vimMode, editorLastResponse, look,/u);
});

test("/config <setting> offers its values and /config <setting> <value> applies and saves immediately", async () => {
  const { run, tuiPath } = await harness();
  const values = await run("/config commandOutput");
  assert.deepEqual(values.selection!.items.map((item) => item.command), [
    "/config commandOutput off",
    "/config commandOutput short",
    "/config commandOutput normal",
    "/config commandOutput long",
  ]);
  assert.equal(values.selection!.items[2]!.meta, "current");
  const applied = await run("/config commandOutput short");
  assert.match(applied.response ?? "", /Command output: short\. Applied now\./u);
  assert.deepEqual(applied.tuiPreferences, { commandOutput: "short" });
  const vim = await run("/config vimMode on");
  assert.deepEqual(vim.tuiPreferences, { vimMode: true });
  assert.deepEqual((await run("/config notifications.method bell")).tuiPreferences, { notifications: { method: "bell" } });
  assert.deepEqual((await run("/config scrollSpeed 2.5")).tuiPreferences, { scrollSpeed: 2.5 });
  const saved = await readTuiPreferences(tuiPath);
  assert.equal(saved.status, "ok");
  if (saved.status === "ok") {
    assert.equal(saved.preferences.commandOutput, "short");
    assert.equal(saved.preferences.vimMode, true);
    assert.equal(saved.preferences.scrollSpeed, 2.5);
    assert.equal(saved.preferences.notifications?.method, "bell");
  }
  assert.equal((await run("/config vimMode")).response?.startsWith("Vim mode: on."), true);
});

test("a value that is not valid names the valid ones and saves nothing", async () => {
  const { run, tuiPath } = await harness();
  const bad = await run("/config commandOutput loud");
  assert.equal(bad.exitCode, 1);
  assert.match(bad.response ?? "", /Unknown value for commandOutput: loud\. Valid values: off, short, normal, long\./u);
  assert.match((await run("/config scrollSpeed 99")).response ?? "", /Unknown value for scrollSpeed: 99\./u);
  assert.match((await run("/config history.maxBytes 100")).response ?? "", /Unknown value for history\.maxBytes: 100\./u);
  assert.match((await run("/config statusLine model")).response ?? "", /has its own command: \/statusline/u);
  assert.equal((await readTuiPreferences(tuiPath)).status, "missing", "nothing was written");
});

test("history settings go to the CLI config, keep other keys and say a restart is needed", async () => {
  const { run, configPath } = await harness();
  await writeFile(configPath, JSON.stringify({ ui: { locale: "en-US" }, history: { persistence: "save-all" } }));
  const capped = await run("/config history.maxBytes 65536");
  assert.match(capped.response ?? "", /History size cap: 65536\. Saved; it takes effect after you restart the CLI/u);
  assert.equal(capped.tuiPreferences, undefined, "not a terminal UI preference");
  const none = await run("/config history.persistence none");
  assert.match(none.response ?? "", /restart/u);
  const file = JSON.parse(await readFile(configPath, "utf8")) as { ui: { locale: string }; history: Record<string, unknown> };
  assert.deepEqual(file.history, { persistence: "none", maxBytes: 65536 });
  assert.equal(file.ui.locale, "en-US", "other keys stay");
  assert.match((await run("/config list")).response ?? "", /history\.maxBytes = 65536 \(restart required\)/u);
});

test("value parsing accepts on/off words and refuses everything else", () => {
  const vim = CONFIG_SETTINGS.find((setting) => setting.key === "vimMode")!;
  assert.deepEqual(parseConfigValue(vim, "TRUE"), { ok: true, display: "on", tui: { vimMode: true } });
  assert.equal(parseConfigValue(vim, "maybe").ok, false);
});

test("/config is for the terminal UI only", async () => {
  const submit = createCommandCenter({
    getApp: async () => ({ sessionId: "s", traceId: "t", submitPrompt: async () => ({ response: "m" }) }) as never,
    getMode: () => "build",
    resumeApp: async () => {
      throw new Error("not used");
    },
  } as never);
  assert.match(((await submit({ text: "/config" } as never, {} as never)) as Reply).response ?? "", /only available in the terminal UI/u);
});

test("row 1707: seasonalTheme is off by default, saves through /config and is validated in tui.json", async () => {
  const { run, tuiPath } = await harness();
  assert.match((await run("/config list")).response ?? "", /seasonalTheme = off/u);
  await run("/config seasonalTheme auto");
  const read = await readTuiPreferences(tuiPath);
  assert.equal(read.status === "ok" ? read.preferences.seasonalTheme : undefined, "auto");
  await run("/config seasonalTheme lunar-new-year");
  const manual = await readTuiPreferences(tuiPath);
  assert.equal(manual.status === "ok" ? manual.preferences.seasonalTheme : undefined, "lunar-new-year");
  await run("/config seasonalTheme off");
  const off = await readTuiPreferences(tuiPath);
  assert.equal(off.status === "ok" ? off.preferences.seasonalTheme : undefined, "off");
  await run("/config seasonalTheme christmas");
  const refused = await readTuiPreferences(tuiPath);
  assert.equal(refused.status === "ok" ? refused.preferences.seasonalTheme : undefined, "off", "an unknown name is refused");
});
