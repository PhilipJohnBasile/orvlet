// Run with: pnpm exec tsx --test packages/services/test/repoWikiHost.test.ts
// Row 1619 Host slice (specs/repo-wiki.md, "Host job runner and storage"): the Local Host
// walks a synthetic on-disk repo, stores the wiki outside it, rebuilds nothing on an
// unchanged tree (even across a fresh service instance), rebuilds one group for one changed
// file, and supports cancel. No model runs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import test from "node:test";
import { createRepoWikiService } from "../src/repo-wiki/repoWikiService.js";
import { createRepoWikiStore } from "../src/repo-wiki/repoWikiStore.js";

const SECRET_TEXT = "top-secret-token-value";
const GIT_TEXT = "git-internal-marker";
const DEP_TEXT = "dependency-marker";
const BUILD_TEXT = "build-output-marker";
const IGNORED_TEXT = "gitignored-marker";
const LINKED_TEXT = "linked-file-marker";

async function writeTree(root: string, entries: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(entries)) {
    const absolute = join(root, path);
    await mkdir(join(absolute, ".."), { recursive: true });
    await writeFile(absolute, text);
  }
}

async function snapshotTree(root: string): Promise<[string, string][]> {
  const entries: [string, string][] = [];
  const visit = async (folder: string): Promise<void> => {
    for (const entry of (await readdir(folder, { withFileTypes: true })).toSorted((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const absolute = join(folder, entry.name);
      const path = relative(root, absolute).split(sep).join("/");
      if (entry.isSymbolicLink()) {
        entries.push([path, "symlink"]);
      } else if (entry.isDirectory()) {
        await visit(absolute);
      } else if (entry.isFile()) {
        const bytes = await readFile(absolute);
        entries.push([path, createHash("sha256").update(bytes).digest("hex")]);
      }
    }
  };
  await visit(root);
  return entries;
}

async function makeRepo() {
  const base = await mkdtemp(join(tmpdir(), "orvlet-repo-wiki-"));
  const repo = join(base, "repo");
  const storeDir = join(base, "app-data", "repo-wiki");
  await writeTree(repo, {
    "src/a.ts": "export function alpha() {}\n",
    "src/b.ts": "export function beta() {}\n",
    "docs/guide.md": "# Guide\n",
    "README.md": "# Hi\n",
    ".gitignore": "ignored.txt\n",
    "ignored.txt": `${IGNORED_TEXT}\n`,
    ".env": `TOKEN=${SECRET_TEXT}\n`,
    ".git/config": `${GIT_TEXT}\n`,
    "node_modules/dep/index.js": `${DEP_TEXT}\n`,
    "dist/bundle.js": `${BUILD_TEXT}\n`,
    "outside.txt": `${LINKED_TEXT}\n`,
  });
  await symlink(join(repo, "outside.txt"), join(repo, "src", "linked.ts"));
  const ref = { workspacePath: repo };
  const makeService = (onFileRead?: (path: string) => Promise<void>) =>
    createRepoWikiService({
      store: createRepoWikiStore(storeDir),
      ...(onFileRead ? { onFileRead } : {}),
    });
  return { base, repo, storeDir, ref, makeService };
}

test("host run stores the wiki outside the repo; excluded contents never reach storage", async () => {
  const { repo, storeDir, ref, makeService } = await makeRepo();
  const before = await snapshotTree(repo);
  const service = makeService();

  const started = await service.generate(ref);
  assert.equal(started.running, true);
  await service.whenIdle();

  const status = await service.status(ref);
  assert.equal(status.running, false);
  assert.equal(status.exists, true);
  assert.equal(status.lastRun?.outcome, "built");
  assert.ok((status.lastRun?.rebuildPageIds.length ?? 0) > 0);

  const { wiki } = await service.getWiki(ref);
  assert.ok(wiki);
  const catalogued = wiki.catalog.groups.flatMap((group) => group.files).sort();
  assert.deepEqual(catalogued, [
    ".gitignore",
    "README.md",
    "docs/guide.md",
    "outside.txt",
    "src/a.ts",
    "src/b.ts",
  ]);
  const storedText = await readFile(createRepoWikiStore(storeDir).fileFor(repo), "utf8");
  for (const marker of [SECRET_TEXT, GIT_TEXT, DEP_TEXT, BUILD_TEXT, IGNORED_TEXT, LINKED_TEXT]) {
    if (marker === LINKED_TEXT) {
      // outside.txt itself is a regular included file; the symlinked copy must not be catalogued.
      assert.ok(!catalogued.includes("src/linked.ts"));
      continue;
    }
    assert.ok(!storedText.includes(marker), `${marker} must not reach storage`);
  }
  assert.ok(wiki.catalog.excluded.some((entry) => entry.path === ".env"));
  assert.ok(wiki.catalog.excluded.some((entry) => entry.path === "src/linked.ts"));

  // Storage is outside the repo and the source tree is untouched.
  assert.ok(!createRepoWikiStore(storeDir).fileFor(repo).startsWith(repo));
  assert.deepEqual(await snapshotTree(repo), before);
});

test("second run over an unchanged tree rebuilds nothing, across a service restart", async () => {
  const { ref, makeService } = await makeRepo();
  const first = makeService();
  await first.generate(ref);
  await first.whenIdle();
  const firstWiki = (await first.getWiki(ref)).wiki;
  assert.ok(firstWiki);

  // A fresh service instance over the same store = a Host restart with persisted hashes.
  const restarted = makeService();
  await restarted.generate(ref);
  await restarted.whenIdle();
  const status = await restarted.status(ref);
  assert.equal(status.lastRun?.outcome, "unchanged");
  assert.deepEqual(status.lastRun?.rebuildPageIds, []);
  assert.equal(status.lastRun?.changed, 0);
  assert.deepEqual((await restarted.getWiki(ref)).wiki?.pages, firstWiki.pages);
});

test("one changed file rebuilds exactly its group page", async () => {
  const { repo, ref, makeService } = await makeRepo();
  const service = makeService();
  await service.generate(ref);
  await service.whenIdle();
  const beforePages = (await service.getWiki(ref)).wiki!.pages;

  await writeFile(join(repo, "src", "a.ts"), "export function alphaChanged() {}\n");
  await service.generate(ref);
  await service.whenIdle();

  const status = await service.status(ref);
  assert.deepEqual(status.lastRun?.rebuildPageIds, ["(architecture)", "src"]);
  assert.equal(status.lastRun?.changed, 1);
  const afterPages = (await service.getWiki(ref)).wiki!.pages;
  const byId = (pages: typeof afterPages, id: string) => pages.find((page) => page.id === id)!;
  assert.match(byId(afterPages, "src").body, /alphaChanged/u);
  assert.deepEqual(byId(afterPages, "docs"), byId(beforePages, "docs"));
  assert.deepEqual(byId(afterPages, "index"), byId(beforePages, "index"));
});

test("cancel stops a running job, stores nothing, and a later run succeeds; one job per repo", async () => {
  const { ref, makeService } = await makeRepo();
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate;
  });
  let blocked = false;
  const service = makeService(async () => {
    if (!blocked) {
      blocked = true;
      await gate;
    }
  });

  await service.generate(ref);
  // The job is parked inside the walk: a second start for the same repo is refused.
  await assert.rejects(service.generate(ref), /already running/u);

  await service.cancel(ref);
  release();
  await service.whenIdle();

  const status = await service.status(ref);
  assert.equal(status.running, false);
  assert.equal(status.exists, false);

  await service.generate(ref);
  await service.whenIdle();
  assert.equal((await service.status(ref)).exists, true);
});

test("delete removes the stored wiki; invalid requests are refused at runtime", async () => {
  const { base, ref, makeService } = await makeRepo();
  const service = makeService();
  await service.generate(ref);
  await service.whenIdle();
  assert.equal((await service.status(ref)).exists, true);

  const afterDelete = await service.deleteWiki(ref);
  assert.equal(afterDelete.exists, false);
  assert.deepEqual(await service.getWiki(ref), {});

  await assert.rejects(service.status({ workspacePath: "relative/path" }), /project folder/u);
  await assert.rejects(service.status({ workspacePath: join(base, "missing") }), /does not exist/u);
  await assert.rejects(
    service.status({ ...ref, workspaceIdentity: "remote:example" }),
    /local projects only/u,
  );
  await assert.rejects(service.status(null as never), /project folder/u);
  // A file (not a folder) is refused too.
  const filePath = join(base, "a-file");
  await writeFile(filePath, "x");
  await assert.rejects(service.status({ workspacePath: filePath }), /does not exist/u);
  assert.ok((await stat(filePath)).isFile());
});
