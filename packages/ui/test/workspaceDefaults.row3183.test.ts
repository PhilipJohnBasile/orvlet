// Row 3183: the workspace-defaults table lists only what the repository file sets, secrets by name.
// Run with: cd packages/ui && ../../node_modules/.bin/tsx --test test/workspaceDefaults.row3183.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type { ProjectEnvironmentDefinition } from "@orvlet/shared";
import { workspaceDefaultsRows } from "../src/environments/environmentUiModel.ts";

const base: ProjectEnvironmentDefinition = {
  version: 1,
  actions: [],
  servers: [],
  env: {},
  secrets: {},
};

test("row 3183: no file or an empty file yields no defaults rows", () => {
  assert.deepEqual(workspaceDefaultsRows(undefined), []);
  assert.deepEqual(workspaceDefaultsRows(base), []);
});

test("row 3183: settings, browser check, env and secret names become rows in order", () => {
  const rows = workspaceDefaultsRows({
    ...base,
    settings: { imageAttachmentMaxMb: 4 },
    autoVerify: false,
    env: { ZETA: "z", ALPHA: "a" },
    secrets: { API_KEY: "api-key-credential" },
  });
  assert.deepEqual(rows, [
    { id: "image-attachment-max-mb", label: "Largest image attachment", value: "4 MB" },
    { id: "auto-verify", label: "Browser check after UI changes", value: "Off" },
    { id: "env-ALPHA", label: "Environment variable ALPHA", value: "a" },
    { id: "env-ZETA", label: "Environment variable ZETA", value: "z" },
    { id: "secret-API_KEY", label: "Secret API_KEY", value: "From the credential store" },
  ]);
});

test("row 3183: a secret's credential name is never shown as its value", () => {
  const rows = workspaceDefaultsRows({ ...base, secrets: { TOKEN: "the-credential-name" } });
  assert.equal(rows.length, 1);
  assert.doesNotMatch(rows[0]!.value, /the-credential-name/u);
});
