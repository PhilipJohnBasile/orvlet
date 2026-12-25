// specs/terminal-settings-import.md (row 2387): reading other terminals' fonts, colours and keybindings.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importTerminalSettings, normalizeTerminalBinding } from "../src/terminal/terminalSettingsImport.js";

async function homeWith(files: Record<string, string>): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "orvlet-terminal-import-"));
  for (const [path, content] of Object.entries(files)) {
    const target = join(home, path);
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, content);
  }
  return home;
}

test("normalises terminal key chords to Cmd/Ctrl/Alt/Shift order", () => {
  assert.equal(normalizeTerminalBinding("t", "CTRL+SHIFT"), "Ctrl+Shift+T");
  assert.equal(normalizeTerminalBinding("T", "CMD | SHIFT"), "Cmd+Shift+T");
  assert.equal(normalizeTerminalBinding("1", "Alt"), "Alt+1");
  assert.equal(normalizeTerminalBinding("Tab", "Control"), "Ctrl+Tab");
  assert.equal(normalizeTerminalBinding("not/a/key", "Cmd"), null);
});

test("Kitty font, colours and tab keybindings are read, unsupported actions are reported", async () => {
  const home = await homeWith({
    "Library/Application Support/kitty/kitty.conf": [
      "font_family JetBrains Mono",
      "font_size 14",
      "foreground #eeeeee",
      "background #111111",
      "color1 #ff0000",
      "map ctrl+shift+t new_tab",
      "map ctrl+shift+w close_tab",
      "map ctrl+shift+u send_text all hello",
    ].join("\n"),
  });
  const report = importTerminalSettings({ home });
  const kitty = report.sources.find((source) => source.id === "kitty")!;
  assert.equal(kitty.found, true);
  assert.equal(kitty.fontFamily, "JetBrains Mono");
  assert.equal(kitty.fontSize, 14);
  assert.equal(kitty.theme?.background, "#111111");
  assert.equal(kitty.theme?.red, "#ff0000");
  assert.deepEqual(
    kitty.keybindings.mapped.map((mapping) => [mapping.action, mapping.binding]),
    [
      ["newTab", "Ctrl+Shift+T"],
      ["closeTab", "Ctrl+Shift+W"],
    ],
  );
  assert.equal(kitty.keybindings.unmapped.length, 1);
  assert.equal(kitty.keybindings.unmapped[0]!.sourceAction, "send_text all hello");
  assert.deepEqual(report.settings.terminalKeybindings, {
    newTab: "Ctrl+Shift+T",
    closeTab: "Ctrl+Shift+W",
  });
});

test("Alacritty TOML font, colours and keyboard bindings are read", async () => {
  const home = await homeWith({
    ".alacritty.toml": `
[font]
size = 12.5
[font.normal]
family = "MesloLGS NF"
[colors.primary]
background = "#000000"
foreground = "#ffffff"
[colors.normal]
red = "#cc0000"
[colors.bright]
red = "#ff5555"
[[keyboard.bindings]]
key = "T"
mods = "Control|Shift"
action = "CreateNewTab"
[[keyboard.bindings]]
key = "W"
mods = "Control|Shift"
action = "CloseTab"
`,
  });
  const report = importTerminalSettings({ home });
  const alacritty = report.sources.find((source) => source.id === "alacritty")!;
  assert.equal(alacritty.found, true);
  assert.equal(alacritty.fontFamily, "MesloLGS NF");
  assert.equal(alacritty.fontSize, 12.5);
  assert.equal(alacritty.theme?.foreground, "#ffffff");
  assert.equal(alacritty.theme?.brightRed, "#ff5555");
  assert.equal(alacritty.keybindings.mapped.length, 2);
  assert.equal(alacritty.keybindings.unmapped.length, 0);
});

test("WezTerm Lua literal font, colours and tab actions are read; other actions are not guessed", async () => {
  const home = await homeWith({
    ".wezterm.lua": `
local wezterm = require 'wezterm'
return {
  font = wezterm.font("Hack Nerd Font"),
  font_size = 13,
  colors = {
    background = "#101010",
    foreground = "#f0f0f0",
    cursor_bg = "#abcdef",
  },
  keys = {
    { key = "t", mods = "CMD", action = wezterm.action.SpawnTab "CurrentPaneDomain" },
    { key = "w", mods = "CMD", action = wezterm.action.CloseCurrentTab { confirm = true } },
    { key = "k", mods = "CMD", action = wezterm.action.ClearScrollback "ScrollbackOnly" },
  },
}
`,
  });
  const report = importTerminalSettings({ home });
  const wezterm = report.sources.find((source) => source.id === "wezterm")!;
  assert.equal(wezterm.fontFamily, "Hack Nerd Font");
  assert.equal(wezterm.fontSize, 13);
  assert.equal(wezterm.theme?.background, "#101010");
  assert.equal(wezterm.theme?.cursor, "#abcdef");
  assert.deepEqual(
    wezterm.keybindings.mapped.map((mapping) => [mapping.action, mapping.binding]),
    [
      ["newTab", "Cmd+T"],
      ["closeTab", "Cmd+W"],
    ],
  );
  assert.equal(wezterm.keybindings.unmapped.length, 1);
});

test("Warp theme colours and keybindings are read from ~/.warp", async () => {
  const home = await homeWith({
    ".warp/themes/night.yaml": `
name: Night
background: "#0b0b0b"
foreground: "#e0e0e0"
accent: "#00aaff"
terminal_colors:
  normal:
    red: "#aa0000"
  bright:
    red: "#ff0000"
`,
    ".warp/keybindings.yaml": `
keybindings:
  - key: "cmd+shift+t"
    action: "new_tab"
  - key: "cmd+shift+w"
    action: "close_tab"
`,
  });
  const report = importTerminalSettings({ home });
  const warp = report.sources.find((source) => source.id === "warp")!;
  assert.equal(warp.found, true);
  assert.equal(warp.theme?.background, "#0b0b0b");
  assert.equal(warp.theme?.cursor, "#00aaff");
  assert.equal(warp.theme?.red, "#aa0000");
  assert.equal(warp.keybindings.mapped.length, 2);
});

test("missing sources are listed and nothing is applied", async () => {
  const home = await homeWith({});
  const report = importTerminalSettings({ home });
  assert.equal(report.sources.filter((source) => source.found).length, 0);
  assert.deepEqual(report.settings, {});
  assert.ok(report.notes.some((note) => note.includes("no configuration file found")));
  assert.ok(report.notes.some((note) => note.includes("Nothing could be imported")));
});

test("the first source wins each field and colours merge across sources", async () => {
  const home = await homeWith({
    "Library/Application Support/kitty/kitty.conf": "font_family Kitty Font\nbackground #101010",
    ".alacritty.toml": `
[font.normal]
family = "Alacritty Font"
[colors.primary]
foreground = "#eeeeee"
background = "#202020"
`,
  });
  const report = importTerminalSettings({ home });
  assert.equal(report.settings.terminalFontFamily, "Kitty Font");
  assert.equal(report.settings.terminalTheme?.background, "#101010", "kitty came first");
  assert.equal(report.settings.terminalTheme?.foreground, "#eeeeee", "missing fields fill from alacritty");
});
