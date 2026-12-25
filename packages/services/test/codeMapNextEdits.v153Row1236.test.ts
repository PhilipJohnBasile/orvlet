// specs/next-edit-import-bindings-v153-row-1236.md: import aliases and namespaces remain navigable
// after an indexed definition changes. Run with: pnpm exec tsx --test packages/services/test/codeMapNextEdits.v153Row1236.test.ts
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { changedDefinitionHints } from "@orvlet/shared";
import { createCodeMapService } from "../src/code-map/codeMapService.js";
import { createCodeMapStore } from "../src/code-map/codeMapStore.js";

async function fixture(files: Record<string, string>, target: string) {
  const base = await mkdtemp(join(tmpdir(), "orvlet-next-edit-bindings-"));
  const root = join(base, "project");
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(root, path);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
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
      return service.nextEditLocations({ workspace, path: join(root, target), ...changedDefinitionHints(previous, next) });
    },
    async cleanup() {
      service.disposeAll();
      await rm(base, { recursive: true, force: true });
    },
  };
}

const API = "export function fetchUser(id: string): string {\n  return id;\n}\n";

test("next-edit navigation follows named aliases and namespace imports", async () => {
  const h = await fixture(
    {
      "src/api.ts": API,
      "src/named.ts": 'import { fetchUser as loadUser } from "./api.js";\nexport const profile = loadUser("1");\n',
      "src/namespace.ts": 'import * as api from "./api.js";\nexport const reference = api.fetchUser;\nexport const settings = api.fetchUser("1");\n',
      "src/commonjs.ts": 'const api = require("./api.js");\nexport const call = api.fetchUser("1");\nconst { fetchUser: loadCommon } = require("./api.js");\nexport const common = loadCommon("1");\n',
    },
    "src/api.ts",
  );
  try {
    await h.build();

    const renamed = await h.ask(API, API.replace("fetchUser", "loadProfile"));
    assert.equal(renamed.status, "ok");
    if (renamed.status !== "ok") return;
    assert.deepEqual(
      renamed.locations.map(({ path, line, preview }) => [path, line, preview]),
      [
        ["src/commonjs.ts", 2, 'export const call = api.fetchUser("1");'],
        ["src/commonjs.ts", 3, 'const { fetchUser: loadCommon } = require("./api.js");'],
        ["src/named.ts", 1, 'import { fetchUser as loadUser } from "./api.js";'],
        ["src/namespace.ts", 2, "export const reference = api.fetchUser;"],
        ["src/namespace.ts", 3, 'export const settings = api.fetchUser("1");'],
      ],
    );

    const signature = await h.ask(API, API.replace("fetchUser(id: string)", "fetchUser(id: string, options?: object)"));
    assert.equal(signature.status, "ok");
    if (signature.status !== "ok") return;
    assert.deepEqual(
      signature.locations.map(({ path, line }) => [path, line]),
      [["src/commonjs.ts", 2], ["src/commonjs.ts", 4], ["src/named.ts", 2], ["src/namespace.ts", 2], ["src/namespace.ts", 3]],
      "signature suggestions use each import's local name and omit unchanged import declarations",
    );
  } finally {
    await h.cleanup();
  }
});

test("next-edit navigation follows Python from-import aliases and module aliases", async () => {
  const source = "def fetch_user(user_id: str) -> str:\n    return user_id\n";
  const h = await fixture(
    {
      "api.py": source,
      "named.py": "from api import fetch_user as load_user\nprofile = load_user(\"1\")\n",
      "namespace.py": "import api as api_alias\nsettings = api_alias.fetch_user(\"1\")\n",
    },
    "api.py",
  );
  try {
    await h.build();
    const result = await h.ask(source, source.replace("fetch_user", "load_profile"));
    assert.equal(result.status, "ok");
    if (result.status !== "ok") return;
    assert.deepEqual(
      result.locations.map(({ path, line }) => [path, line]),
      [["named.py", 1], ["namespace.py", 2]],
    );
  } finally {
    await h.cleanup();
  }
});

test("default imports follow signature changes while a local rename needs no dependent import edit", async () => {
  const source = "export default function fetchUser(id: string): string {\n  return id;\n}\n";
  const h = await fixture(
    {
      "src/api.ts": source,
      "src/profile.ts": 'import loadUser from "./api.js";\nexport const profile = loadUser("1");\n',
    },
    "src/api.ts",
  );
  try {
    await h.build();
    const renamed = await h.ask(source, source.replace("fetchUser", "loadProfile"));
    assert.deepEqual(renamed, { status: "ok", symbols: [], locations: [] });

    const signature = await h.ask(source, source.replace("fetchUser(id: string)", "fetchUser(id: string, options?: object)"));
    assert.equal(signature.status, "ok");
    if (signature.status !== "ok") return;
    assert.deepEqual(signature.locations.map(({ path, line }) => [path, line]), [["src/profile.ts", 2]]);
  } finally {
    await h.cleanup();
  }
});
