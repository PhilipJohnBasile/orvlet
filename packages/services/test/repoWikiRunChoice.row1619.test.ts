// Run with: pnpm exec tsx --test packages/services/test/repoWikiRunChoice.row1619.test.ts
// Row 1619 (specs/repo-wiki.md, "Per-run model and language" and "Staleness check"): with a
// scripted model port (no live model) — a run's language reaches the prompt and is recorded per
// page; an unchanged tree re-proses stored pages only for an explicit language/model change
// (listings untouched) and otherwise makes zero model calls; an explicitly chosen model is
// resolved through the port and its locality recorded; an unknown model leaves listings only;
// checkStale marks exactly the changed group page and writes and sends nothing.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { RepoWikiModelChoice } from "@orvlet/shared/repo-wiki-host";
import {
  buildRepoWikiProsePrompt,
  type RepoWikiProseModelPort,
} from "../src/repo-wiki/repoWikiProse.js";
import { createRepoWikiService } from "../src/repo-wiki/repoWikiService.js";
import { createRepoWikiStore } from "../src/repo-wiki/repoWikiStore.js";

const DEFAULT_SELECTION = { providerId: "local-fixture", modelId: "fixture-model" };
const NOW = 1_700_000_456_000;

function scriptedPort(options: { requestedLocal?: boolean; knownModels?: string[] } = {}) {
  const calls: { prompt: string; selection: { providerId: string; modelId: string } }[] = [];
  const requested: RepoWikiModelChoice[] = [];
  const port: RepoWikiProseModelPort = {
    async readSelection() {
      return DEFAULT_SELECTION;
    },
    async resolveRequested({ requested: choice }) {
      requested.push(choice);
      const id = `${choice.providerId}/${choice.modelId}`;
      if (!(options.knownModels ?? []).includes(id)) throw new Error(`${id} is not a configured model`);
      return { selection: { providerId: choice.providerId, modelId: choice.modelId }, local: options.requestedLocal ?? true };
    },
    async generateText(params) {
      calls.push({ prompt: params.prompt, selection: params.selection });
      // Prose cites a listing line (specs/repo-wiki.md, "Grounding check"), as real prose must.
      const listing = params.prompt.split("\n").filter((line) => !/for example/u.test(line)).join("\n");
      const cite = /[A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)*\.[A-Za-z0-9]+:\d+/u.exec(listing)?.[0];
      return { text: `Prose ${calls.length} for this page${cite ? `, see \`${cite}\`` : ""}.`, selection: params.selection };
    },
  };
  return { port, calls, requested };
}

async function makeRepo(port: RepoWikiProseModelPort) {
  const base = await mkdtemp(join(tmpdir(), "orvlet-repo-wiki-choice-"));
  const repo = join(base, "repo");
  const storeDir = join(base, "app-data", "repo-wiki");
  for (const [path, text] of Object.entries({
    // Each prose page needs a listing line to cite (the overview: the configuration read).
    "src/a.ts": "export function alpha() {}\nexport const mode = process.env.FIXTURE_MODE;\n",
    "docs/guide.md": "# Guide\n",
    "docs/notes.ts": "export function beta() {}\n",
  })) {
    await mkdir(join(repo, path, ".."), { recursive: true });
    await writeFile(join(repo, path), text);
  }
  const store = createRepoWikiStore(storeDir);
  const service = createRepoWikiService({ store, now: () => NOW, proseModel: port });
  const ref = { workspacePath: repo };
  return { repo, service, ref, storeFile: store.fileFor(repo) };
}

const byId = <T extends { id: string }>(pages: readonly T[], id: string) => pages.find((page) => page.id === id)!;

test("the prompt names the run's language and keeps paths and citations verbatim", () => {
  const prompt = buildRepoWikiProsePrompt({ title: "src", body: "listing" }, "es");
  assert.match(prompt, /Write in Spanish/u);
  assert.match(prompt, /keep file paths, symbol names and citations exactly as written/u);
  assert.match(buildRepoWikiProsePrompt({ title: "src", body: "listing" }), /Write in English/u);
});

test("a language choice is recorded per page; an unchanged tree re-proses only on a language change", async () => {
  const fake = scriptedPort();
  const { service, ref } = await makeRepo(fake.port);
  await service.generate({ ...ref, language: "fr" });
  await service.whenIdle();
  const first = (await service.getWiki(ref)).wiki!;
  assert.equal(fake.calls.length, 3, "both group pages and the overview were prosed");
  assert.ok(fake.calls.every((call) => /Write in French/u.test(call.prompt)));
  assert.equal(byId(first.pages, "src").prose?.language, "fr");
  const status = await service.status(ref);
  assert.equal(status.lastRun?.prose?.language, "fr");
  assert.equal(status.lastRun?.prose?.modelLocal, true);

  // Same language, unchanged tree: zero rebuilds and zero model calls.
  await service.generate({ ...ref, language: "fr" });
  await service.whenIdle();
  assert.equal(fake.calls.length, 3, "no model call for an unchanged tree in the same language");
  // No language at all (the default request) is also model-free.
  await service.generate(ref);
  await service.whenIdle();
  assert.equal(fake.calls.length, 3);

  // A different language re-proses the stored pages; listings and hashes stay as they were.
  await service.generate({ ...ref, language: "de" });
  await service.whenIdle();
  assert.equal(fake.calls.length, 6, "both stored group pages and the overview were re-prosed in German");
  assert.ok(fake.calls.slice(3).every((call) => /Write in German/u.test(call.prompt)));
  const second = (await service.getWiki(ref)).wiki!;
  assert.equal(byId(second.pages, "src").prose?.language, "de");
  assert.equal(byId(second.pages, "src").body, byId(first.pages, "src").body, "listing untouched");
  assert.deepEqual(byId(second.pages, "index"), byId(first.pages, "index"));
  const after = await service.status(ref);
  assert.equal(after.lastRun?.outcome, "unchanged");
  assert.deepEqual(after.lastRun?.rebuildPageIds, []);
  assert.equal(after.lastRun?.prose?.language, "de");
});

test("an explicitly chosen model is resolved, used and recorded with its locality", async () => {
  const fake = scriptedPort({ knownModels: ["cloud-fixture/big-model"], requestedLocal: false });
  const { service, ref } = await makeRepo(fake.port);
  await service.generate({ ...ref, model: { providerId: "cloud-fixture", modelId: "big-model" } });
  await service.whenIdle();
  assert.equal(fake.requested.length, 1);
  assert.ok(fake.calls.length > 0);
  assert.ok(fake.calls.every((call) => call.selection.modelId === "big-model"));
  const wiki = (await service.getWiki(ref)).wiki!;
  assert.equal(byId(wiki.pages, "src").prose?.model, "cloud-fixture/big-model");
  const status = await service.status(ref);
  assert.equal(status.lastRun?.prose?.requested, true);
  assert.equal(status.lastRun?.prose?.modelLocal, false);

  // The same explicit model on an unchanged tree finds every stored page already written by it.
  const before = fake.calls.length;
  await service.generate({ ...ref, model: { providerId: "cloud-fixture", modelId: "big-model" } });
  await service.whenIdle();
  assert.equal(fake.calls.length, before, "same explicit model + unchanged tree: no new calls");
});

test("an unknown requested model leaves factual listings and says why", async () => {
  const fake = scriptedPort({ knownModels: [] });
  const { service, ref } = await makeRepo(fake.port);
  await service.generate({ ...ref, model: { providerId: "nope", modelId: "missing" } });
  await service.whenIdle();
  assert.equal(fake.calls.length, 0, "no text request without a configured model");
  const wiki = (await service.getWiki(ref)).wiki!;
  assert.equal(wiki.staticOnly, true);
  assert.match(byId(wiki.pages, "src").body, /alpha/u);
  const status = await service.status(ref);
  assert.equal(status.lastRun?.prose?.outcome, "unavailable");
  assert.match(status.lastRun?.prose?.detail ?? "", /not a configured model/u);
});

test("an invalid model or language choice is refused before any job starts", async () => {
  const fake = scriptedPort();
  const { service, ref } = await makeRepo(fake.port);
  await assert.rejects(
    service.generate({ ...ref, language: "xx" as never }),
    /model or language choice is not valid/u,
  );
  await assert.rejects(
    service.generate({ ...ref, model: { providerId: "", modelId: "m" } }),
    /model or language choice is not valid/u,
  );
  assert.equal((await service.status(ref)).exists, false);
});

test("checkStale marks exactly the changed page, and writes and sends nothing", async () => {
  const fake = scriptedPort();
  const { repo, service, ref, storeFile } = await makeRepo(fake.port);
  const unbuilt = await service.checkStale(ref);
  assert.equal(unbuilt.exists, false);
  assert.deepEqual(unbuilt.stalePageIds, []);

  await service.generate(ref);
  await service.whenIdle();
  const calls = fake.calls.length;
  const stored = await readFile(storeFile, "utf8");

  const fresh = await service.checkStale(ref);
  assert.equal(fresh.upToDate, true);
  assert.deepEqual(fresh.stalePageIds, []);

  await writeFile(join(repo, "src", "a.ts"), "export function alphaChanged() {}\n");
  const stale = await service.checkStale(ref);
  assert.equal(stale.upToDate, false);
  assert.deepEqual(stale.stalePageIds, ["(architecture)", "src"]);
  assert.equal(stale.changed, 1);
  assert.equal(stale.added, 0);

  await mkdir(join(repo, "lib"), { recursive: true });
  await writeFile(join(repo, "lib", "c.ts"), "export const gamma = 1;\n");
  const grown = await service.checkStale(ref);
  // The new "lib" group is an addition (no stored page to mark); the index lists groups, so it is stale too.
  assert.deepEqual(grown.stalePageIds, ["(architecture)", "index", "src"]);
  assert.equal(grown.added, 1);

  assert.equal(await readFile(storeFile, "utf8"), stored, "the stored wiki is byte-identical");
  assert.equal(fake.calls.length, calls, "checking made no model call");
  assert.equal((await service.status(ref)).running, false, "checking started no job");

  // The refresh then rebuilds what the check reported (plus the new group).
  await service.generate(ref);
  await service.whenIdle();
  assert.deepEqual((await service.status(ref)).lastRun?.rebuildPageIds, ["(architecture)", "index", "lib", "src"]);
  assert.equal((await service.checkStale(ref)).upToDate, true);
});
