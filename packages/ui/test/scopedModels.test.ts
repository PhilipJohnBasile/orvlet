// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/scopedModels.test.ts
// specs/scoped-models.md: folder model resolution (including the remote/local identity separation)
// and the model cycle order.
import assert from "node:assert/strict";
import test from "node:test";
import {
  appSettingsSchema,
  matchesPathModelScope,
  modelCycleListSchema,
  pathModelScopesSchema,
  pathModelScopeWorkspaceKey,
  resolveNextCycledModel,
  resolvePathModelScope,
  type ModelSelection,
  type PathModelScopes,
} from "@orvlet/shared";
import { extractMentionedWorkspacePaths } from "../src/v4/composer/V4ComposerFolderScope.js";

const cheap: ModelSelection = { providerId: "local", modelId: "small" };
const strong: ModelSelection = { providerId: "cloud", modelId: "large", options: { reasoningLevel: "high" } };

const LOCAL_KEY = "/Users/me/project";
const REMOTE_KEY = "remote:ssh:build-box:/Users/me/project";

const scopes: PathModelScopes = {
  [LOCAL_KEY]: {
    rules: [
      { id: "docs", glob: "docs/**", modelSelection: cheap },
      { id: "ts", glob: "src/**/*.ts", modelSelection: strong, profileId: "reviewer", profileName: "Reviewer" },
      { id: "any-md", glob: "**/*.md", profileId: "planner", profileName: "Planner" },
    ],
  },
};

test("globs: * stays in a folder, ** crosses folders and docs/** matches docs itself", () => {
  assert.equal(matchesPathModelScope("docs/**", "docs"), true);
  assert.equal(matchesPathModelScope("docs/**", "docs/guide/intro.md"), true);
  assert.equal(matchesPathModelScope("docs/**", "documents/a.md"), false);
  assert.equal(matchesPathModelScope("src/*.ts", "src/a.ts"), true);
  assert.equal(matchesPathModelScope("src/*.ts", "src/deep/a.ts"), false);
  assert.equal(matchesPathModelScope("src/**/*.ts", "src/deep/a.ts"), true);
  assert.equal(matchesPathModelScope("src/?.ts", "src/a.ts"), true);
});

test("the first rule matching every target wins; mixed targets or none select nothing", () => {
  assert.equal(resolvePathModelScope(scopes, LOCAL_KEY, ["./docs/"])?.id, "docs");
  assert.equal(resolvePathModelScope(scopes, LOCAL_KEY, ["./docs/a.md", "docs/b/c.md"])?.id, "docs");
  // docs/readme.md also matches **/*.md, but docs/** comes first.
  assert.equal(resolvePathModelScope(scopes, LOCAL_KEY, ["docs/readme.md"])?.id, "docs");
  assert.equal(resolvePathModelScope(scopes, LOCAL_KEY, ["src/app/main.ts"])?.id, "ts");
  // Targets spanning docs and src match no single rule.
  assert.equal(resolvePathModelScope(scopes, LOCAL_KEY, ["docs/a.md", "src/b.ts"]), undefined);
  // ... unless a later rule covers them all.
  assert.equal(resolvePathModelScope(scopes, LOCAL_KEY, ["docs/a.md", "notes/b.md"])?.id, "any-md");
  assert.equal(resolvePathModelScope(scopes, LOCAL_KEY, []), undefined);
  // Paths outside the project never match.
  assert.equal(resolvePathModelScope(scopes, LOCAL_KEY, ["../docs/a.md", "/etc/docs"]), undefined);
});

test("a remote workspace never uses a local folder's rules for the same path, and vice versa", () => {
  const remoteWorkspace = { workspacePath: LOCAL_KEY, workspaceIdentity: REMOTE_KEY };
  const localWorkspace = { workspacePath: LOCAL_KEY };
  assert.equal(pathModelScopeWorkspaceKey(remoteWorkspace), REMOTE_KEY);
  assert.equal(pathModelScopeWorkspaceKey(localWorkspace), LOCAL_KEY);
  assert.equal(pathModelScopeWorkspaceKey({ workspacePath: LOCAL_KEY, workspaceIdentity: "  " }), LOCAL_KEY);
  assert.equal(
    resolvePathModelScope(scopes, pathModelScopeWorkspaceKey(remoteWorkspace), ["docs/a.md"]),
    undefined,
  );
  const withRemote: PathModelScopes = {
    ...scopes,
    [REMOTE_KEY]: { rules: [{ id: "remote-docs", glob: "docs/**", modelSelection: strong }] },
  };
  assert.equal(
    resolvePathModelScope(withRemote, pathModelScopeWorkspaceKey(remoteWorkspace), ["docs/a.md"])?.id,
    "remote-docs",
  );
  assert.equal(
    resolvePathModelScope(withRemote, pathModelScopeWorkspaceKey(localWorkspace), ["docs/a.md"])?.id,
    "docs",
  );
});

test("stored values drop unreadable rules without affecting other settings", () => {
  const parsed = pathModelScopesSchema.parse({
    [LOCAL_KEY]: {
      rules: [
        { id: "ok", glob: "docs/**", modelSelection: cheap },
        { id: "no-target", glob: "docs/**" },
        { id: "escape", glob: "../outside/**", modelSelection: cheap },
        "garbage",
      ],
    },
    "": { rules: [{ id: "x", glob: "a/**", modelSelection: cheap }] },
    other: "garbage",
  });
  assert.deepEqual(parsed, { [LOCAL_KEY]: { rules: [{ id: "ok", glob: "docs/**", modelSelection: cheap }] } });
  const settings = appSettingsSchema.parse({ pathModelScopes: "garbage", modelCycleList: [cheap, "x", strong] });
  assert.deepEqual(settings.pathModelScopes, {});
  assert.deepEqual(settings.modelCycleList, [cheap, strong]);
  assert.equal(modelCycleListSchema.parse(Array.from({ length: 12 }, () => cheap)).length, 9);
});

test("mentioned workspace paths come from the composer's file and folder links", () => {
  assert.deepEqual(
    extractMentionedWorkspacePaths(
      "Fix [@intro.md](./docs/intro.md) and [@docs](./docs/) using $skill [plugin](plugin://x@y) [s](#sess_1) [r](mcp-resource://a) and [web](https://e.com)",
    ),
    ["./docs/intro.md", "./docs/"],
  );
  assert.deepEqual(extractMentionedWorkspacePaths("no mentions"), []);
});

test("cycling goes forward and backward, wraps and skips unusable entries", () => {
  const a: ModelSelection = { providerId: "p", modelId: "a" };
  const b: ModelSelection = { providerId: "p", modelId: "b" };
  const gone: ModelSelection = { providerId: "p", modelId: "gone" };
  const c: ModelSelection = { providerId: "q", modelId: "c" };
  const list = [a, b, gone, c];
  const isUsable = (selection: ModelSelection) => selection.modelId !== "gone";
  const step = (current: ModelSelection | null, direction: "forward" | "backward") =>
    resolveNextCycledModel({ list, current, direction, isUsable });
  assert.deepEqual(step(a, "forward"), { selection: b, position: 2, count: 3 });
  assert.deepEqual(step(b, "forward"), { selection: c, position: 3, count: 3 });
  assert.deepEqual(step(c, "forward"), { selection: a, position: 1, count: 3 });
  assert.deepEqual(step(a, "backward"), { selection: c, position: 3, count: 3 });
  // A model outside the list goes to the first entry (backward: the last).
  assert.equal(step({ providerId: "z", modelId: "z" }, "forward")?.selection, a);
  assert.equal(step(null, "backward")?.selection, c);
  assert.equal(
    resolveNextCycledModel({ list: [gone], current: a, direction: "forward", isUsable }),
    undefined,
  );
});

test("the same model with two reasoning levels cycles between the levels", () => {
  const low: ModelSelection = { providerId: "p", modelId: "m", options: { reasoningLevel: "low" } };
  const high: ModelSelection = { providerId: "p", modelId: "m", options: { reasoningLevel: "high" } };
  const other: ModelSelection = { providerId: "p", modelId: "n" };
  const list = [low, high, other];
  const next = (current: ModelSelection) =>
    resolveNextCycledModel({ list, current, direction: "forward", isUsable: () => true })?.selection;
  assert.equal(next(low), high);
  assert.equal(next(high), other);
  // A level that is not listed matches the model's first entry.
  assert.equal(next({ providerId: "p", modelId: "m", options: { reasoningLevel: "medium" } }), high);
});
