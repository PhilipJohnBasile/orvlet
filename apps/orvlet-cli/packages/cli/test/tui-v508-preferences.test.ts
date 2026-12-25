// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/tui-v508-preferences.test.ts
// specs/tui-v508-terminal-additions.md: `/raw`, `/leader`, `/pets` and `/screen-reader` through the
// command center with an isolated home; `/skill a,b` building the multi-skill prompt and its
// refusals; and the read-only prompt-history search on a real session database, including the
// history-persistence-off gate of the input facade.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { ProjectId } from "@orvlet/contracts";
import { SqliteSessionStore } from "../../adapters/src/storage/session-store/sqlite-session-store.ts";
import { createInputFacade } from "../../bootstrap/src/app/input-facade.ts";
import { createCommandCenter } from "../src/command-center/create.ts";
import { buildManualSkillsPrompt } from "../src/command-center/slash-commands.ts";
import { readTuiPreferences, resolveTuiPreferencesPath } from "../src/tui-preferences/file.ts";
import { resolveTuiPetPreference } from "../src/tui-preferences/pet-sprite-file.ts";

const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

type Reply = { response?: string; tuiPreferences?: Record<string, unknown>; selection?: { items: Array<{ command: string; meta?: string }> } };

function center(extra: Record<string, unknown>, prompts: string[] = []) {
  const submit = createCommandCenter({
    getApp: async () =>
      ({
        sessionId: "s",
        traceId: "t",
        submitPrompt: async (input: { text?: string } | string) => {
          prompts.push(typeof input === "string" ? input : (input.text ?? ""));
          return { response: "model" };
        },
      }) as never,
    resumeApp: async () => {
      throw new Error("not used");
    },
    ...extra,
  } as never);
  return async (text: string) => (await submit({ text } as never, {} as never)) as Reply;
}

test("/raw, /screen-reader and /leader save one key each and refuse conflicts", async () => {
  const home = await tempDir("orvlet-v508-prefs-");
  const path = resolveTuiPreferencesPath({ HOME: home });
  await writeFile(join(home, "keep.txt"), "");
  const run = center({ tuiPreferencesPath: path });

  const raw = await run("/raw on");
  assert.deepEqual(raw.tuiPreferences, { rawScrollback: true });
  assert.equal((await run("/raw")).tuiPreferences?.rawScrollback, false, "/raw toggles the saved value");
  assert.match((await run("/raw maybe")).response ?? "", /Usage: \/raw/u);

  const sr = await run("/screen-reader on");
  assert.deepEqual(sr.tuiPreferences, { screenReader: true });
  assert.match((await run("/screen-reader")).response ?? "", /is on for the next start/u);

  assert.match((await run("/leader")).response ?? "", /Leader key ctrl\+x: a toggleApis, b toggleSidebar/u);
  const conflict = await run("/leader key ctrl+f");
  assert.match(conflict.response ?? "", /Leader key ctrl\+f is already bound to searchTranscript\. Nothing was saved\./u);
  assert.equal(conflict.tuiPreferences, undefined);
  assert.match((await run("/leader key ctrl+c")).response ?? "", /reserved/u);
  const moved = await run("/leader key ctrl+o");
  assert.equal((moved.tuiPreferences!.leader as { key: string }).key, "ctrl+o");
  assert.match((await run("/leader bind q rm -rf")).response ?? "", /neither a leader action/u);
  const bound = await run("/leader bind q /diff");
  assert.match(bound.response ?? "", /Leader q runs \/diff/u);
  assert.match((await run("/leader unbind q")).response ?? "", /unbound/u);
  assert.equal(((await run("/leader off")).tuiPreferences!.leader as { key: null }).key, null);

  const saved = await readTuiPreferences(path);
  assert.equal(saved.status, "ok");
  if (saved.status === "ok") {
    assert.equal(saved.preferences.rawScrollback, false);
    assert.equal(saved.preferences.screenReader, true);
    assert.equal(saved.preferences.leader?.key, null);
  }
  // Mode 0600 temp-and-rename write (the existing writer) keeps other keys.
  assert.match(await readFile(path, "utf8"), /"version": 1/u);
  // Invalid leader bindings make the file invalid when read.
  await writeFile(path, JSON.stringify({ leader: { key: "ctrl+x", bindings: { n: "echo hi" } } }));
  assert.equal((await readTuiPreferences(path)).status, "invalid");
});

test("/pets offers built-ins and validates a custom sprite before saving", async () => {
  const home = await tempDir("orvlet-v508-pets-");
  const path = resolveTuiPreferencesPath({ HOME: home });
  const run = center({ tuiPreferencesPath: path });
  const picker = await run("/pets");
  assert.deepEqual(picker.selection?.items.map((item) => item.command), ["/pets off", "/pets pip", "/pets moth"]);
  assert.deepEqual((await run("/pets pip")).tuiPreferences, { pet: { name: "pip" } });

  const bad = join(home, "bad.json");
  await writeFile(bad, JSON.stringify({ version: 1, name: "Bad", frames: { idle: ["\u001b[2Jclear"] } }));
  const refused = await run(`/pets custom ${bad}`);
  assert.match(refused.response ?? "", /only ANSI colour .* Nothing was saved\./u);
  assert.equal(refused.tuiPreferences, undefined);

  const good = join(home, "dot.json");
  await writeFile(good, JSON.stringify({ version: 1, name: "Dot", frames: { idle: ["(.)"], running: ["(o)", "(O)"] } }));
  const saved = await run(`/pets custom ${good}`);
  assert.equal((saved.tuiPreferences!.pet as { sprite?: { name: string } }).sprite?.name, "Dot");
  const read = await readTuiPreferences(path);
  assert.deepEqual(read.status === "ok" ? read.preferences.pet : null, { name: "custom", spritePath: good });
  // Startup reads the sprite file; a file that became invalid turns the pet off with a problem.
  assert.equal((await resolveTuiPetPreference({ name: "custom", spritePath: good })).pet?.sprite?.name, "Dot");
  await writeFile(good, "{");
  const broken = await resolveTuiPetPreference({ name: "custom", spritePath: good });
  assert.deepEqual(broken.pet, { name: "off" });
  assert.match(broken.problem ?? "", /not valid JSON; the pet is off\./u);
});

test("/skill a,b sends one prompt loading both in order; seven, duplicates and unknown names are refused", async () => {
  const prompts: string[] = [];
  const skills = ["review", "tests", "docs", "lint", "perf", "a11y", "sec"].map((name) => ({
    name, description: "", path: `/skills/${name}/SKILL.md`, scope: "workspace", source: "workspace",
  }));
  const run = center({ listSkills: async () => ({ skills, totalDiscovered: skills.length }) }, prompts);
  await run("/skill review,tests fix the flaky test");
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0], buildManualSkillsPrompt(["review", "tests"], "fix the flaky test"));
  assert.match(prompts[0]!, /in this order: `review`, `tests`\.\n1\. Call the `Skill` tool with name `review`\.\n2\. Call the `Skill` tool with name `tests`\./u);
  assert.match(prompts[0]!, /User request:\nfix the flaky test$/u);
  assert.equal((await run(`/skill ${skills.map((skill) => skill.name).join(",")} go`)).response, "At most six skills can be used in one message.");
  assert.equal((await run("/skill review,Review go")).response, "List each skill once.");
  assert.equal((await run("/skill review,nope go")).response, "No skill named nope is available. Use /skill to list skills.");
  assert.equal(prompts.length, 1, "refused commands send nothing");
  // One skill keeps the original prompt.
  await run("/skill review just one");
  assert.match(prompts[1]!, /^Use the skill named `review` for this turn\./u);
});

test("searchInputHistory: current project first, newest first, substring match, gated by persistence", async () => {
  const dir = await tempDir("orvlet-v508-history-");
  const store = await SqliteSessionStore.openStartup({ dbPath: join(dir, "sessions.db") });
  cleanups.unshift(async () => store.close());
  const here = "proj_here" as ProjectId;
  const there = "proj_there" as ProjectId;
  let time = 1_000;
  for (const [projectID, text] of [
    [here, "fix the login test"],
    [there, "fix the deploy script"],
    [here, "explain the cache"],
    [here, "Fix lint warnings"],
  ] as const) {
    await store.recordInputHistory({ projectID, text, kind: "prompt", time: { created: (time += 10) } });
  }
  const found = await store.searchInputHistory({ projectID: here, query: "FIX", limit: 10 });
  assert.deepEqual(found.map((entry) => entry.text), ["Fix lint warnings", "fix the login test", "fix the deploy script"]);
  assert.equal((await store.searchInputHistory({ projectID: here, query: "", limit: 2 })).length, 2);

  const facade = (recordInputHistory: boolean) =>
    createInputFacade({
      inputHistoryStore: store,
      recordInputHistory,
      logger: { warn() {}, info() {}, debug() {}, error() {} } as never,
      prepareUserExecutionBoundary: async () => {},
      runtime: { getProjectId: () => here } as never,
      sessionId: "sess_x" as never,
      traceContext: {} as never,
    });
  assert.deepEqual((await facade(true).searchInputHistory("cache", 10)).map((entry) => entry.text), ["explain the cache"]);
  assert.deepEqual(await facade(false).searchInputHistory("cache", 10), [], "history persistence off: nothing earlier is searchable");
});
