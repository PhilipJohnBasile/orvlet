// specs/next-edit-import-bindings-v153-row-1236.md "Re-exports": a change reaches files that import
// the name through barrel files. Run with: pnpm exec tsx --test packages/services/test/codeMapNextEdits.reexports.test.ts
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { changedDefinitionHints } from "@orvlet/shared";
import { createCodeMapService } from "../src/code-map/codeMapService.js";
import { createCodeMapStore } from "../src/code-map/codeMapStore.js";

const API = "export function fetchUser(id: string): string {\n  return id;\n}\n\nexport function other(): number {\n  return 1;\n}\n";

async function fixture(files: Record<string, string>) {
  const base = await mkdtemp(join(tmpdir(), "orvlet-next-edit-reexports-"));
  const root = join(base, "project");
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(root, path);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  }
  const service = createCodeMapService({ store: createCodeMapStore(join(base, "data")) });
  const workspace = { workspacePath: root };
  return {
    async locations(previous: string, next: string, target = "src/api.ts") {
      await service.build({ workspace });
      await service.whenIdle();
      const result = await service.nextEditLocations({ workspace, path: join(root, target), ...changedDefinitionHints(previous, next) });
      assert.equal(result.status, "ok");
      return result.status === "ok" ? result.locations : [];
    },
    async ask(previous: string, next: string, target = "src/api.ts") {
      return (await this.locations(previous, next, target)).map(({ path, line, preview }) => [path, line, preview] as const);
    },
    async cleanup() {
      service.disposeAll();
      await rm(base, { recursive: true, force: true });
    },
  };
}

test("a rename reaches the barrel's export line and the files that import the name from the barrel, across two hops", async () => {
  const h = await fixture({
    "src/api.ts": API,
    "src/index.ts": 'export { fetchUser } from "./api.js";\nexport const unrelated = 1;\n',
    "src/lib/index.ts": 'export * from "../index.js";\n',
    "src/app.ts": 'import { fetchUser } from "./index.js";\nexport const a = fetchUser("1");\n',
    "src/deep.ts": 'import { fetchUser } from "./lib/index.js";\nexport const d = fetchUser("2");\n',
    "src/ns.ts": 'import * as lib from "./lib/index.js";\nexport const n = lib.fetchUser("3");\n',
    "src/unrelated-user.ts": 'import { unrelated } from "./index.js";\nexport const u = unrelated;\n',
  });
  try {
    const found = await h.ask(API, API.replace("fetchUser", "loadProfile"));
    const byFile = new Map<string, number[]>();
    for (const [path, line] of found) byFile.set(path, [...(byFile.get(path) ?? []), line]);
    assert.deepEqual(byFile.get("src/index.ts"), [1], "the barrel's own export line");
    assert.deepEqual(byFile.get("src/app.ts"), [1, 2], "importer of the barrel");
    assert.deepEqual(byFile.get("src/deep.ts"), [1, 2], "importer through a second barrel (export *)");
    assert.deepEqual(byFile.get("src/ns.ts"), [2], "namespace import of the second barrel");
    assert.equal(byFile.has("src/lib/index.ts"), false, "export * has nothing to edit");
    assert.equal(byFile.has("src/unrelated-user.ts"), false, "importers of other barrel names are not listed");
  } finally {
    await h.cleanup();
  }
});

test("an aliasing barrel lists its line on a rename but not its alias importers; a signature change lists their calls", async () => {
  const files = {
    "src/api.ts": API,
    "src/alias.ts": 'export { fetchUser as getUser } from "./api.js";\n',
    "src/use-alias.ts": 'import { getUser } from "./alias.js";\nexport const x = getUser("1");\n',
  };
  const h = await fixture(files);
  try {
    const renamed = await h.ask(API, API.replace("fetchUser", "loadProfile"));
    assert.deepEqual(renamed.map(([path]) => path), ["src/alias.ts"]);
  } finally {
    await h.cleanup();
  }
  const g = await fixture(files);
  try {
    const signature = await g.ask(API, API.replace("id: string", "id: string, force: boolean"));
    assert.deepEqual(
      signature.map(([path, line]) => `${path}:${line}`),
      ["src/alias.ts:1", "src/use-alias.ts:1", "src/use-alias.ts:2"],
    );
  } finally {
    await g.cleanup();
  }
});

test("multi-line re-export lists and import cycles stay bounded and correct", async () => {
  const h = await fixture({
    "src/api.ts": API,
    "src/a.ts": 'export {\n  other,\n  fetchUser,\n} from "./api.js";\nexport * from "./b.js";\n',
    "src/b.ts": 'export * from "./a.js";\n',
    "src/c.ts": 'import { fetchUser } from "./b.js";\nexport const c = fetchUser("1");\n',
  });
  try {
    const found = await h.ask(API, API.replace("fetchUser", "loadProfile"));
    assert.deepEqual(
      found.map(([path, line]) => `${path}:${line}`).sort(),
      ["src/a.ts:3", "src/c.ts:1", "src/c.ts:2"],
      "the multi-line export names the right line; the a.ts/b.ts export-star cycle terminates",
    );
  } finally {
    await h.cleanup();
  }
});

test("a use through an alias carries the name written on its line, so refreshing a pending location can find it again", async () => {
  const h = await fixture({
    "src/api.ts": API,
    "src/alias.ts": 'export { fetchUser as getUser } from "./api.js";\n',
    "src/use-alias.ts": 'import { getUser } from "./alias.js";\nexport const x = getUser("1");\n',
    "src/rename.ts": 'import { fetchUser as load } from "./api.js";\nexport const y = load("2");\n',
    "src/app.ts": 'import { fetchUser } from "./api.js";\nexport const z = fetchUser("3");\n',
  });
  try {
    const found = await h.locations(API, API.replace("id: string", "id: string, force: boolean"));
    const names = Object.fromEntries(found.map((location) => [`${location.path}:${location.line}`, `${location.symbol}/${location.usageName ?? "-"}`]));
    assert.deepEqual(names, {
      "src/alias.ts:1": "fetchUser/-",
      "src/use-alias.ts:1": "fetchUser/getUser",
      "src/use-alias.ts:2": "fetchUser/getUser",
      "src/rename.ts:2": "fetchUser/load",
      "src/app.ts:1": "fetchUser/-",
      "src/app.ts:2": "fetchUser/-",
    });
  } finally {
    await h.cleanup();
  }
});
