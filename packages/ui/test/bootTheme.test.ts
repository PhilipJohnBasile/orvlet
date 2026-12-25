// The boot theme record: snapshot → store → apply round-trip, normalization, storage I/O.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import {
  BOOT_THEME_STORAGE_KEY,
  applyBootThemeRecord,
  isBootThemeRecordMatchingAppearance,
  normalizeBootThemeRecord,
  readBootThemeRecord,
  snapshotBootThemeRecord,
  writeBootThemeRecord,
  type BootThemeRoot,
} from "../src/lib/bootTheme.js";

function fakeRoot(): BootThemeRoot & {
  classes: Set<string>;
  vars: Map<string, string>;
  attrs: Map<string, string>;
} {
  const classes = new Set<string>();
  const vars = new Map<string, string>();
  const attrs = new Map<string, string>();
  return {
    classes,
    vars,
    attrs,
    classList: {
      contains: (name) => classes.has(name),
      toggle: (name, force) => {
        if (force ?? !classes.has(name)) classes.add(name);
        else classes.delete(name);
      },
    },
    style: {
      getPropertyValue: (name) => vars.get(name) ?? "",
      setProperty: (name, value) => void vars.set(name, value),
      removeProperty: (name) => void vars.delete(name),
    },
    getAttribute: (name) => attrs.get(name) ?? null,
    setAttribute: (name, value) => void attrs.set(name, value),
    removeAttribute: (name) => void attrs.delete(name),
  };
}

function fakeStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
}

test("snapshot captures classes, color variables, fonts and root attributes", () => {
  const root = fakeRoot();
  root.classes.add("dark");
  root.classes.add("theme-orvlet-dark");
  root.attrs.set("data-color-theme-vars", "--color-background,--color-accent");
  root.vars.set("--color-background", "#101014");
  root.vars.set("--color-accent", "#7aa2ff");
  root.vars.set("--font-sans", "Inter");
  root.attrs.set("data-accent", "ocean");
  const record = snapshotBootThemeRecord(root);
  assert.equal(record.dark, true);
  assert.equal(record.themeClass, "theme-orvlet-dark");
  assert.equal(record.variables["--color-background"], "#101014");
  assert.equal(record.variables["--font-sans"], "Inter");
  assert.equal(record.attributes["data-accent"], "ocean");
});

test("snapshot preserves full custom theme maps (>96 variables) alongside font and backdrop tokens", () => {
  const root = fakeRoot();
  root.classes.add("dark");
  root.classes.add("theme-orvlet-dark");
  const varNames: string[] = [];
  for (let i = 0; i < 104; i += 1) {
    const name = `--color-token-${i}`;
    varNames.push(name);
    root.vars.set(name, "#112233");
  }
  root.attrs.set("data-color-theme-vars", varNames.join(","));
  root.vars.set("--font-sans", "Inter");
  root.vars.set("--theme-stage-backdrop", "url(backdrop.svg)");
  const record = snapshotBootThemeRecord(root);
  assert.equal(record.variables["--color-token-103"], "#112233");
  assert.equal(record.variables["--font-sans"], "Inter");
  assert.equal(record.variables["--theme-stage-backdrop"], "url(backdrop.svg)");
});

test("apply paints the record onto a fresh root (the pre-paint frame)", () => {
  const source = fakeRoot();
  source.classes.add("dark");
  source.classes.add("theme-orvlet-dark");
  source.attrs.set("data-color-theme-vars", "--color-background");
  source.vars.set("--color-background", "#0b0d12");
  source.attrs.set("data-contrast", "more");
  const record = snapshotBootThemeRecord(source);

  const fresh = fakeRoot();
  applyBootThemeRecord(fresh, record);
  assert.ok(fresh.classes.has("dark"));
  assert.ok(fresh.classes.has("theme-orvlet-dark"));
  assert.equal(fresh.vars.get("--color-background"), "#0b0d12");
  assert.equal(fresh.attrs.get("data-color-theme-vars"), "--color-background");
  assert.equal(fresh.attrs.get("data-contrast"), "more");
});

test("dim boot theme record snapshots, round-trips, and restores .dark + .theme-orvlet-dim + data-theme-appearance", () => {
  const source = fakeRoot();
  source.classes.add("dark");
  source.classes.add("theme-orvlet-dim");
  source.attrs.set("data-theme-appearance", "dim");
  source.attrs.set("data-color-theme", "slate");
  source.attrs.set("data-color-theme-vars", "--color-background");
  source.vars.set("--color-background", "#26303c");
  const record = snapshotBootThemeRecord(source);
  assert.equal(record.dark, true);
  assert.equal(record.themeClass, "theme-orvlet-dim");
  assert.equal(record.attributes["data-theme-appearance"], "dim");

  const storage = fakeStorage();
  writeBootThemeRecord(storage, record);
  const restored = readBootThemeRecord(storage);
  assert.equal(restored?.themeClass, "theme-orvlet-dim");

  const fresh = fakeRoot();
  applyBootThemeRecord(fresh, restored!);
  assert.ok(fresh.classes.has("dark"));
  assert.ok(fresh.classes.has("theme-orvlet-dim"));
  assert.ok(!fresh.classes.has("theme-orvlet-dark"));
  assert.ok(!fresh.classes.has("theme-orvlet-light"));
  assert.equal(fresh.attrs.get("data-theme-appearance"), "dim");
  assert.equal(fresh.vars.get("--color-background"), "#26303c");
});

test("storage round-trips and bad data normalizes to null or drops fields", () => {
  const storage = fakeStorage();
  writeBootThemeRecord(storage, {
    dark: false,
    themeClass: "theme-orvlet-light",
    variables: { "--color-background": "#ffffff" },
    attributes: {},
  });
  const read = readBootThemeRecord(storage);
  assert.equal(read?.dark, false);
  assert.equal(read?.themeClass, "theme-orvlet-light");
  assert.equal(normalizeBootThemeRecord(null), null);
  assert.equal(normalizeBootThemeRecord({ dark: "yes" }), null);
  const partial = normalizeBootThemeRecord({
    dark: true,
    themeClass: "bogus",
    variables: { ok: "1", bad: 42 },
    attributes: "nope",
  });
  assert.equal(partial?.themeClass, null);
  assert.deepEqual(partial?.variables, { ok: "1" });
  assert.deepEqual(partial?.attributes, {});
});

test("isBootThemeRecordMatchingAppearance detects fresh vs stale cached boot records", () => {
  const dimRecord = {
    dark: true,
    themeClass: "theme-orvlet-dim",
    variables: { "--color-background": "#262a32" },
    attributes: { "data-theme-appearance": "dim" },
  };
  const darkRecord = {
    dark: true,
    themeClass: "theme-orvlet-dark",
    variables: { "--color-background": "#0a0a0b" },
    attributes: { "data-theme-appearance": "dark" },
  };
  const lightRecord = {
    dark: false,
    themeClass: "theme-orvlet-light",
    variables: { "--color-background": "#f6f6f7" },
    attributes: { "data-theme-appearance": "light" },
  };
  assert.equal(isBootThemeRecordMatchingAppearance(dimRecord, "dim"), true);
  assert.equal(isBootThemeRecordMatchingAppearance(dimRecord, "dark"), false);
  assert.equal(isBootThemeRecordMatchingAppearance(darkRecord, "dim"), false);
  assert.equal(isBootThemeRecordMatchingAppearance(darkRecord, "dark"), true);
  assert.equal(isBootThemeRecordMatchingAppearance(lightRecord, "light"), true);
  assert.equal(isBootThemeRecordMatchingAppearance(lightRecord, "dim"), false);
});

test("desktop boot-theme.js paints Dim on frame one for System + OS Dark + preferDimForSystemDark with zero flash", () => {
  const bootScript = readFileSync(
    new URL("../../desktop/src/renderer/public/boot-theme.js", import.meta.url),
    "utf8",
  );
  const runBoot = (entries: Record<string, string>, osDark: boolean) => {
    const root = fakeRoot();
    const map = new Map<string, string>(Object.entries(entries));
    runInNewContext(bootScript, {
      document: { documentElement: root },
      localStorage: {
        getItem: (key: string) => map.get(key) ?? null,
        setItem: (key: string, value: string) => void map.set(key, value),
      },
      window: {
        matchMedia: (query: string) => ({
          matches: query === "(prefers-color-scheme: dark)" ? osDark : false,
        }),
      },
    });
    return root;
  };

  // 1. Relaunch in System mode while OS is Dark with matching Dim boot snapshot: paints Dim + cached vars.
  const dimSnapshot = JSON.stringify({
    dark: true,
    themeClass: "theme-orvlet-dim",
    variables: { "--color-background": "#26303c" },
    attributes: { "data-theme-appearance": "dim", "data-color-theme": "slate" },
  });
  const matching = runBoot(
    {
      "orvlet-theme": "system",
      "orvlet-prefer-dim-for-system-dark": "true",
      [BOOT_THEME_STORAGE_KEY]: dimSnapshot,
    },
    true,
  );
  assert.ok(matching.classes.has("dark"));
  assert.ok(matching.classes.has("theme-orvlet-dim"));
  assert.ok(!matching.classes.has("theme-orvlet-dark"));
  assert.equal(matching.attrs.get("data-theme-appearance"), "dim");
  assert.equal(matching.vars.get("--color-background"), "#26303c");

  // 2. OS switched to Dark while closed (boot record still had Light): paints Dim class, skips stale Light vars.
  const staleLightSnapshot = JSON.stringify({
    dark: false,
    themeClass: "theme-orvlet-light",
    variables: { "--color-background": "#ffffff" },
    attributes: { "data-theme-appearance": "light" },
  });
  const osFlippedToDark = runBoot(
    {
      "orvlet-theme": "system",
      "orvlet-prefer-dim-for-system-dark": "true",
      [BOOT_THEME_STORAGE_KEY]: staleLightSnapshot,
    },
    true,
  );
  assert.ok(osFlippedToDark.classes.has("dark"));
  assert.ok(osFlippedToDark.classes.has("theme-orvlet-dim"));
  assert.ok(!osFlippedToDark.classes.has("theme-orvlet-light"));
  assert.equal(osFlippedToDark.attrs.get("data-theme-appearance"), "dim");
  assert.equal(osFlippedToDark.vars.get("--color-background"), undefined);

  // 3. System + OS Dark with flag off: paints Dark (preserving default behavior).
  const defaultDark = runBoot(
    {
      "orvlet-theme": "system",
      "orvlet-prefer-dim-for-system-dark": "false",
    },
    true,
  );
  assert.ok(defaultDark.classes.has("dark"));
  assert.ok(defaultDark.classes.has("theme-orvlet-dark"));
  assert.ok(!defaultDark.classes.has("theme-orvlet-dim"));
  assert.equal(defaultDark.attrs.get("data-theme-appearance"), "dark");

  // 4. System + OS Light with flag on: paints Light.
  const lightDay = runBoot(
    {
      "orvlet-theme": "system",
      "orvlet-prefer-dim-for-system-dark": "true",
    },
    false,
  );
  assert.ok(!lightDay.classes.has("dark"));
  assert.ok(lightDay.classes.has("theme-orvlet-light"));
  assert.ok(!lightDay.classes.has("theme-orvlet-dim"));
  assert.equal(lightDay.attrs.get("data-theme-appearance"), "light");
});
