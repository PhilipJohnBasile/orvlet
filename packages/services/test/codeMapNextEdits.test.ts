// specs/next-edit-suggestions.md: next-edit locations from a real Tree-sitter code map of a fixture
// project. Renames, signature and member changes find the dependent files' uses with current line
// numbers; body-only edits find nothing; a refreshed index still finds importers; secret files are
// never read; no index and remote projects are unavailable.
// Run with: pnpm exec tsx --test packages/services/test/codeMapNextEdits.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { changedDefinitionHints, CODE_MAP_REMOTE_UNSUPPORTED, NEXT_EDIT_NOT_BUILT } from "@orvlet/shared";
import { createCodeMapService } from "../src/code-map/codeMapService.js";
import { createCodeMapStore } from "../src/code-map/codeMapStore.js";

const API = [
  "export function fetchUser(id: string): string {",
  "  return id;",
  "}",
  "",
  "export class Client {",
  "  request(path: string): string {",
  "    return path;",
  "  }",
  "}",
  "",
].join("\n");

const FIXTURE: Record<string, string> = {
  ".env": "fetchUser=do-not-read\n",
  "src/api.ts": API,
  "src/profile.ts": [
    'import { fetchUser, Client } from "./api.js";',
    "",
    "export function profile(id: string) {",
    "  const client = new Client();",
    '  client.request("/me");',
    "  return fetchUser(id);",
    "}",
    "",
  ].join("\n"),
  "src/settings.ts": ['import { fetchUser } from "./api.js";', "", 'export const settingsName = fetchUser("x");', ""].join("\n"),
  "src/unrelated.ts": "export function other(): number {\n  return 1;\n}\n",
};

async function harness() {
  const base = await mkdtemp(join(tmpdir(), "orvlet-next-edits-"));
  const root = join(base, "project");
  for (const [path, content] of Object.entries(FIXTURE)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  const service = createCodeMapService({ store: createCodeMapStore(join(base, "data")) });
  const workspace = { workspacePath: root };
  return {
    root,
    service,
    workspace,
    async build() {
      await service.build({ workspace });
      await service.whenIdle();
    },
    ask(previous: string, next: string) {
      return service.nextEditLocations({ workspace, path: join(root, "src/api.ts"), ...changedDefinitionHints(previous, next) });
    },
    async cleanup() {
      service.disposeAll();
      await rm(base, { recursive: true, force: true });
    },
  };
}

test("renaming an exported function finds its uses in the dependent files, not in the edited or unrelated files", async () => {
  const h = await harness();
  try {
    assert.deepEqual(await h.ask(API, API.replace("fetchUser", "loadUser")), { status: "unavailable", message: NEXT_EDIT_NOT_BUILT });
    await h.build();
    const result = await h.ask(API, API.replace("fetchUser", "loadUser"));
    assert.equal(result.status, "ok");
    if (result.status !== "ok") return;
    assert.deepEqual(result.symbols, [{ name: "fetchUser", kind: "function", line: 1 }]);
    assert.deepEqual(
      result.locations.map((location) => [location.path, location.line, location.column, location.preview]),
      [
        ["src/profile.ts", 1, 10, 'import { fetchUser, Client } from "./api.js";'],
        ["src/profile.ts", 6, 10, "return fetchUser(id);"],
        ["src/settings.ts", 1, 10, 'import { fetchUser } from "./api.js";'],
        ["src/settings.ts", 3, 29, 'export const settingsName = fetchUser("x");'],
      ],
    );
    assert.equal(result.locations[0]!.absolutePath, join(h.root, "src/profile.ts"));
  } finally {
    await h.cleanup();
  }
});

test("a changed method signature finds member calls; a body-only edit finds nothing", async () => {
  const h = await harness();
  try {
    await h.build();
    const signature = await h.ask(API, API.replace("request(path: string)", "request(path: string, init?: object)"));
    assert.equal(signature.status, "ok");
    if (signature.status !== "ok") return;
    assert.deepEqual(signature.symbols, [{ name: "request", kind: "method", line: 6 }]);
    assert.deepEqual(
      signature.locations.map((location) => [location.path, location.line, location.column]),
      [["src/profile.ts", 5, 10]],
    );
    const body = await h.ask(API, API.replace("  return id;", "  return id.trim();"));
    assert.deepEqual(body, { status: "ok", symbols: [], locations: [] });
  } finally {
    await h.cleanup();
  }
});

test("an index refreshed after the rename still finds the importers that use the old name", async () => {
  const h = await harness();
  try {
    const renamed = API.replace("fetchUser", "loadUser");
    await writeFile(join(h.root, "src/api.ts"), renamed);
    await h.build();
    const result = await h.ask(API, renamed);
    assert.equal(result.status, "ok");
    if (result.status !== "ok") return;
    assert.deepEqual(result.symbols.map((symbol) => symbol.name), ["fetchUser"]);
    assert.deepEqual([...new Set(result.locations.map((location) => location.path))], ["src/profile.ts", "src/settings.ts"]);
  } finally {
    await h.cleanup();
  }
});

test("a referencing file that now points to a secret file is never read; line numbers come from the files now", async () => {
  const h = await harness();
  try {
    await h.build();
    await unlink(join(h.root, "src/settings.ts"));
    await symlink(join(h.root, ".env"), join(h.root, "src/settings.ts"));
    await writeFile(join(h.root, "src/profile.ts"), `// moved down\n${FIXTURE["src/profile.ts"]!}`);
    const result = await h.ask(API, API.replace("fetchUser", "loadUser"));
    assert.equal(result.status, "ok");
    if (result.status !== "ok") return;
    assert.deepEqual(
      result.locations.map((location) => [location.path, location.line]),
      [
        ["src/profile.ts", 2],
        ["src/profile.ts", 7],
      ],
    );
    assert.ok(!JSON.stringify(result).includes("do-not-read"));
  } finally {
    await h.cleanup();
  }
});

test("files outside the code map, remote projects and invalid requests are refused", async () => {
  const h = await harness();
  try {
    await h.build();
    const outside = await h.service.nextEditLocations({ workspace: h.workspace, path: join(h.root, "README.md"), changedLines: [1], removedNames: [] });
    assert.equal(outside.status, "unavailable");
    const remote = await h.service.nextEditLocations({
      workspace: { workspacePath: h.root, workspaceIdentity: "remote:ssh:host:/srv/app" },
      path: "src/api.ts",
      changedLines: [1],
      removedNames: [],
    });
    assert.deepEqual(remote, { status: "unavailable", message: CODE_MAP_REMOTE_UNSUPPORTED });
    await assert.rejects(
      h.service.nextEditLocations({ workspace: h.workspace, path: "src/api.ts", changedLines: [1], removedNames: ["not a name"] }),
      /Expected an identifier/u,
    );
    // A relative path works like the absolute one.
    const relative = await h.service.nextEditLocations({ workspace: h.workspace, path: "src/api.ts", changedLines: [1], removedNames: [] });
    assert.equal(relative.status === "ok" && relative.locations.length, 4);
  } finally {
    await h.cleanup();
  }
});
