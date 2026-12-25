// Row 3182: the per-workspace provider switch's pure file, parsing, toggles and reset.
// Run with: pnpm exec tsx --test packages/shared/test/workspace-model-providers.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  clearWorkspaceProviders,
  emptyWorkspaceProvidersFile,
  isProviderDisabledForWorkspace,
  parseWorkspaceProvidersText,
  resolveWorkspaceProviders,
  serializeWorkspaceProvidersFile,
  setWorkspaceProviderEnabled,
  workspaceProviderKey,
  type WorkspaceProvidersFile,
} from "../src/workspace-model-providers.ts";

test("the workspace key is the identity when present and the folder otherwise", () => {
  assert.equal(workspaceProviderKey({ workspacePath: "/work/a", workspaceIdentity: " remote-a " }), "remote-a");
  assert.equal(workspaceProviderKey({ workspacePath: " /work/a ", workspaceIdentity: "  " }), "/work/a");
  assert.equal(workspaceProviderKey({ workspacePath: "  " }), undefined);
});

test("a missing project follows the global settings", () => {
  const file = emptyWorkspaceProvidersFile();
  assert.deepEqual(resolveWorkspaceProviders(file, "/work/a"), { disabledProviders: [] });
  assert.equal(isProviderDisabledForWorkspace(file, "/work/a", "ollama"), false);
  assert.deepEqual(resolveWorkspaceProviders(file, undefined), { disabledProviders: [] });
});

test("turning a provider off only changes that project, and turning it on removes the entry", () => {
  const other = setWorkspaceProviderEnabled(emptyWorkspaceProvidersFile(), "/work/b", "ollama", false);
  assert.ok(other.ok);
  const off = setWorkspaceProviderEnabled(other.file, "/work/a", "ollama", false);
  assert.ok(off.ok);
  assert.deepEqual(resolveWorkspaceProviders(off.file, "/work/a"), { disabledProviders: ["ollama"] });
  assert.deepEqual(resolveWorkspaceProviders(off.file, "/work/b"), { disabledProviders: ["ollama"] });
  const stillOff = setWorkspaceProviderEnabled(off.file, "/work/a", "openai", false);
  assert.ok(stillOff.ok);
  assert.deepEqual(resolveWorkspaceProviders(stillOff.file, "/work/a"), {
    disabledProviders: ["ollama", "openai"],
  });
  const on = setWorkspaceProviderEnabled(stillOff.file, "/work/a", "ollama", true);
  assert.ok(on.ok);
  assert.deepEqual(resolveWorkspaceProviders(on.file, "/work/a"), { disabledProviders: ["openai"] });
  const lastOn = setWorkspaceProviderEnabled(on.file, "/work/a", "openai", true);
  assert.ok(lastOn.ok);
  assert.deepEqual(resolveWorkspaceProviders(lastOn.file, "/work/a"), { disabledProviders: [] });
  assert.deepEqual(resolveWorkspaceProviders(lastOn.file, "/work/b"), { disabledProviders: ["ollama"] });
});

test("reset clears one project and leaves another project's switches", () => {
  let file = emptyWorkspaceProvidersFile();
  for (const key of ["/work/a", "/work/b"]) {
    const applied = setWorkspaceProviderEnabled(file, key, "ollama", false);
    assert.ok(applied.ok);
    file = applied.file;
  }
  const reset = clearWorkspaceProviders(file, "/work/a");
  assert.deepEqual(resolveWorkspaceProviders(reset, "/work/a"), { disabledProviders: [] });
  assert.deepEqual(resolveWorkspaceProviders(reset, "/work/b"), { disabledProviders: ["ollama"] });
  assert.equal(clearWorkspaceProviders(reset, "/work/missing"), reset);
});

test("invalid provider ids and an empty project key are refused", () => {
  const file = emptyWorkspaceProvidersFile();
  assert.equal(setWorkspaceProviderEnabled(file, "/work/a", "  ", false).ok, false);
  assert.equal(setWorkspaceProviderEnabled(file, "", "ollama", false).ok, false);
  const long = "x".repeat(121);
  assert.equal(setWorkspaceProviderEnabled(file, "/work/a", long, false).ok, false);
});

test("parsing keeps valid entries, drops invalid ones and reports a broken file", () => {
  const parsed = parseWorkspaceProvidersText(
    JSON.stringify({
      version: 1,
      projects: {
        "/work/a": { disabledProviders: ["ollama", "ollama", 4, " openai ", ""] },
        "/work/b": { disabledProviders: [] },
        "/work/c": "not an entry",
        "": { disabledProviders: ["x"] },
      },
    }),
  );
  assert.equal(parsed.invalid, false);
  assert.deepEqual(parsed.file.projects, {
    "/work/a": { disabledProviders: ["ollama", "openai"] },
  });
  assert.equal(parseWorkspaceProvidersText("{").invalid, true);
  assert.equal(parseWorkspaceProvidersText(JSON.stringify({ version: 2, projects: {} })).invalid, true);
  assert.deepEqual(parseWorkspaceProvidersText(undefined), { file: emptyWorkspaceProvidersFile(), invalid: false });
});

test("the serialized file round-trips through the parser", () => {
  const applied = setWorkspaceProviderEnabled(emptyWorkspaceProvidersFile(), "/work/a", "ollama", false);
  assert.ok(applied.ok);
  const text = serializeWorkspaceProvidersFile(applied.file);
  assert.ok(text.endsWith("\n"));
  const parsed = parseWorkspaceProvidersText(text);
  assert.equal(parsed.invalid, false);
  assert.deepEqual(parsed.file, applied.file);
  const cloned: WorkspaceProvidersFile = JSON.parse(text) as WorkspaceProvidersFile;
  assert.deepEqual(cloned, applied.file);
});
