import assert from "node:assert/strict";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { act } from "react";
import { settingsHarness } from "./settingsUiHarness.js";

// specs/raw-config-editor.md: the mounted dialog, the real settings service and a real settings file.

async function harness() {
  return settingsHarness(
    async () => (await import("../src/settings/RawConfigEditorDialog.js")).RawConfigEditorDialog,
  );
}

function edited(text: string, change: (value: Record<string, unknown>) => void): string {
  const value = JSON.parse(text) as Record<string, unknown>;
  change(value);
  return JSON.stringify(value, null, 2);
}

test("raw settings editor saves only valid changes through the settings service and reloads", async () => {
  const env = await harness();
  try {
    // A settings file with a value the editor does not change.
    await env.settingService.update({ recentProjects: ["/tmp/a"] });
    const initial = await readFile(env.settingsFile, "utf8");

    await env.click("settings-raw-config-edit-button");
    await env.waitFor(() => Boolean(env.textarea()?.value), "the editor has loaded the persisted settings");
    const shown = env.textarea()?.value ?? "";
    assert.match(shown, /"recentProjects"/);

    await env.type("");
    assert.equal(env.textarea()?.value, "", "clearing the draft keeps it empty for replacement text");

    // Unknown key: refused, nothing written.
    await env.type(edited(shown, (value) => (value.notASetting = true)));
    await env.click("settings-raw-config-save-button");
    await env.waitFor(() => env.errorText() !== "", "the save displays the validation error");
    assert.match(env.errorText(), /Unknown setting: notASetting/);
    assert.equal(await readFile(env.settingsFile, "utf8"), initial);

    // Removed key: refused.
    await env.type(edited(shown, (value) => delete value.recentProjects));
    await env.click("settings-raw-config-save-button");
    await env.waitFor(() => env.errorText() !== "", "the save displays the validation error");
    assert.match(env.errorText(), /can't be removed here: recentProjects/);
    assert.equal(await readFile(env.settingsFile, "utf8"), initial);

    // Invalid value: refused by the schema.
    await env.type(edited(shown, (value) => (value.recentProjects = "not a list")));
    await env.click("settings-raw-config-save-button");
    await env.waitFor(() => env.errorText() !== "", "the save displays the validation error");
    assert.match(env.errorText(), /Invalid value for recentProjects/);
    assert.equal(await readFile(env.settingsFile, "utf8"), initial);

    // Malformed JSON: refused.
    await env.type("{ not json");
    await env.click("settings-raw-config-save-button");
    assert.notEqual(env.errorText(), "");
    assert.equal(await readFile(env.settingsFile, "utf8"), initial);

    // Valid change: written atomically by the service and shown after reopening.
    await env.type(edited(shown, (value) => (value.recentProjects = ["/tmp/b", "/tmp/a"])));
    await env.click("settings-raw-config-save-button");
    await env.waitFor(() => env.textarea() === null, "the save completes");
    assert.equal(env.textarea(), null, "the dialog closes after saving");
    const saved = JSON.parse(await readFile(env.settingsFile, "utf8")) as { recentProjects: string[] };
    assert.deepEqual(saved.recentProjects, ["/tmp/b", "/tmp/a"]);
    assert.deepEqual((await env.settingService.get()).recentProjects, ["/tmp/b", "/tmp/a"]);

    await env.settingService.update({ recentProjects: ["/tmp/c", "/tmp/b", "/tmp/a"] });
    await env.click("settings-raw-config-edit-button");
    await env.waitFor(() => Boolean(env.textarea()?.value), "the editor has loaded the persisted settings");
    assert.deepEqual(
      (JSON.parse(env.textarea()?.value ?? "{}") as { recentProjects: string[] }).recentProjects,
      ["/tmp/c", "/tmp/b", "/tmp/a"],
    );
    // Let the "Settings saved." toast finish its timers before the DOM is torn down.
    await act(async () => new Promise((resolve) => setTimeout(resolve, 3_500)));
  } finally {
    await env.dispose();
  }
});

test("raw settings editor refuses changing a value set by the managed settings file", async () => {
  const env = await harness();
  try {
    await mkdir(join(env.home, ".orvlet", "v2"), { recursive: true });
    await writeFile(
      process.env.ORVLET_MANAGED_POLICY_FILE!,
      JSON.stringify({ recentProjects: ["/managed"] }),
    );
    await env.settingService.update({ recentProjects: ["/tmp/a"] });
    const before = await readFile(env.settingsFile, "utf8");
    await env.click("settings-raw-config-edit-button");
    await env.waitFor(() => Boolean(env.textarea()?.value), "the editor has loaded the persisted settings");
    const shown = env.textarea()?.value ?? "";
    assert.deepEqual((JSON.parse(shown) as { recentProjects: string[] }).recentProjects, ["/managed"]);
    await env.type(edited(shown, (value) => (value.recentProjects = ["/mine"])));
    await env.click("settings-raw-config-save-button");
    await env.waitFor(() => env.errorText() !== "", "the save displays the validation error");
    assert.match(env.errorText(), /Set by your administrator: recentProjects/);
    assert.equal(await readFile(env.settingsFile, "utf8"), before);
  } finally {
    await env.dispose();
  }
});

test("a value changed elsewhere while the editor is open is kept; the same key changed in both is a conflict", async () => {
  const env = await harness();
  try {
    await env.settingService.update({ recentProjects: ["/tmp/a"], offlineMode: false });
    await env.click("settings-raw-config-edit-button");
    await env.waitFor(() => Boolean(env.textarea()?.value), "the editor has loaded the persisted settings");
    const shown = env.textarea()?.value ?? "";

    // Work Offline is turned on from the app menu while the editor is open.
    await act(async () => {
      await env.settingService.update({ offlineMode: true });
    });
    // The user changes another key and saves: offlineMode is not reverted.
    await env.type(edited(shown, (value) => (value.recentProjects = ["/tmp/b"])));
    await env.click("settings-raw-config-save-button");
    await env.waitFor(() => env.textarea() === null, "the save completes");
    assert.equal(env.textarea(), null, "the dialog closes after saving");
    let saved = JSON.parse(await readFile(env.settingsFile, "utf8")) as { recentProjects: string[]; offlineMode: boolean };
    assert.equal(saved.offlineMode, true, "the concurrent change survives");
    assert.deepEqual(saved.recentProjects, ["/tmp/b"]);

    // The same key changed elsewhere and in the draft: nothing is saved.
    await env.click("settings-raw-config-edit-button");
    await env.waitFor(() => Boolean(env.textarea()?.value), "the editor has loaded the persisted settings");
    const reopened = env.textarea()?.value ?? "";
    await act(async () => {
      await env.settingService.update({ recentProjects: ["/elsewhere"] });
    });
    await env.type(edited(reopened, (value) => (value.recentProjects = ["/mine"])));
    await env.click("settings-raw-config-save-button");
    await env.waitFor(() => env.errorText() !== "", "the save displays the validation error");
    assert.match(env.errorText(), /Changed elsewhere while you were editing: recentProjects/);
    saved = JSON.parse(await readFile(env.settingsFile, "utf8")) as { recentProjects: string[]; offlineMode: boolean };
    assert.deepEqual(saved.recentProjects, ["/elsewhere"]);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 3_500)));
  } finally {
    await env.dispose();
  }
});
