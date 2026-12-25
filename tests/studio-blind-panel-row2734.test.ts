// Row 2734 (specs/model-studio-blind-panel-row2734.md): labels are shuffled per prompt and hide the arm until judged; the
// ranking maps back to arms; the gate ships an adapter only when it beats the prompted base with zero fabrications; the runner
// asks the Engine for the three arms (the adapter by its library id) and writes `shipped` into the adapter record only on a pass.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { blindPanelRequestSchemas, blindPanelView, judgePanel, shuffleArms, type BlindPanelRecord } from "../packages/shared/src/train-and-export/index.ts";
import { BlindPanelRunner, parsePanelPrompts } from "../packages/desktop/src/main/training/studioBlindPanelRow2734.ts";

test("every prompt gets a permutation of the three arms and the shuffle is reproducible", () => {
  const seen = new Set<string>();
  for (let index = 0; index < 12; index += 1) {
    const arms = shuffleArms(11, index);
    assert.deepEqual(Object.values(arms).sort(), ["adapter", "base", "prompted_base"]);
    assert.deepEqual(arms, shuffleArms(11, index));
    seen.add(Object.values(arms).join());
  }
  assert.ok(seen.size > 1, "the order differs between prompts");
});

const item = (promptId: string, arms: { A: "base" | "prompted_base" | "adapter"; B: "base" | "prompted_base" | "adapter"; C: "base" | "prompted_base" | "adapter" }) => ({ promptId, prompt: promptId, answers: { A: "a", B: "b", C: "c" }, arms });

test("the ranking maps back to arms; the gate needs a better rank than the prompted base and zero fabrications", () => {
  const items = [item("p1", { A: "adapter", B: "base", C: "prompted_base" }), item("p2", { A: "base", B: "prompted_base", C: "adapter" })];
  const good = judgePanel({ items }, [
    { promptId: "p1", ranks: { A: 1, B: 3, C: 2 }, fabrications: { A: 0, B: 1, C: 0 } },
    { promptId: "p2", ranks: { A: 3, B: 2, C: 1 }, fabrications: { A: 0, B: 0, C: 0 } },
  ]);
  assert.equal(good.canShip, true);
  assert.deepEqual(good.averageRank, { base: 3, prompted_base: 2, adapter: 1 });
  const invented = judgePanel({ items }, [
    { promptId: "p1", ranks: { A: 1, B: 3, C: 2 }, fabrications: { A: 1, B: 0, C: 0 } },
    { promptId: "p2", ranks: { A: 3, B: 2, C: 1 }, fabrications: { A: 0, B: 0, C: 0 } },
  ]);
  assert.equal(invented.canShip, false);
  assert.match(invented.reason, /fabricated 1/u);
  const worse = judgePanel({ items }, [
    { promptId: "p1", ranks: { A: 3, B: 2, C: 1 }, fabrications: { A: 0, B: 0, C: 0 } },
    { promptId: "p2", ranks: { A: 1, B: 2, C: 3 }, fabrications: { A: 0, B: 0, C: 0 } },
  ]);
  assert.equal(worse.canShip, false);
  assert.throws(() => judgePanel({ items }, [{ promptId: "p1", ranks: { A: 1, B: 1, C: 2 }, fabrications: { A: 0, B: 0, C: 0 } }, { promptId: "p2", ranks: { A: 1, B: 2, C: 3 }, fabrications: { A: 0, B: 0, C: 0 } }]), /ranks 1, 2 and 3/u);
  assert.throws(() => judgePanel({ items }, [{ promptId: "p1", ranks: { A: 1, B: 2, C: 3 }, fabrications: { A: 0, B: 0, C: 0 } }]), /every prompt/u);
  const record = { id: "x", state: "awaiting_judgement", items } as unknown as BlindPanelRecord;
  assert.ok(blindPanelView(record).items.every((entry) => entry.arms === undefined), "arms are hidden until judged");
  assert.ok(blindPanelView({ ...record, state: "judged" }).items.every((entry) => entry.arms !== undefined));
  assert.equal(blindPanelRequestSchemas[0].safeParse({ op: "startBlindPanel", adapterId: "a", promptsPath: "rel.jsonl", promptedSystem: "x" }).success, false);
});

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "blind-panel-"));
  const adaptersRoot = join(dir, "adapters");
  await mkdir(join(adaptersRoot, "law-adapter"), { recursive: true });
  const recordFile = join(adaptersRoot, "law-adapter", ".orvlet-adapter.json");
  await writeFile(recordFile, JSON.stringify({ format: "orvlet.adapter", id: "law-adapter", baseModel: "orvlet/tiny" }));
  await writeFile(join(dir, "prompts.jsonl"), ["one", "two", "three"].map((prompt) => JSON.stringify({ prompt })).join("\n"));
  const calls: { model: string; lora?: unknown; system?: boolean }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/lora-adapters")) return new Response(JSON.stringify([{ id: 4, path: "law-adapter", scale: 0 }]), { status: 200 });
    const body = JSON.parse(String(init?.body)) as { model: string; lora?: unknown; messages: { role: string; content: string }[] };
    calls.push({ model: body.model, ...(body.lora ? { lora: body.lora } : {}), system: body.messages[0]!.role === "system" });
    const arm = body.lora ? "adapter" : body.messages[0]!.role === "system" ? "prompted" : "base";
    return new Response(JSON.stringify({ choices: [{ message: { content: `${arm} says ${body.messages.at(-1)!.content}` } }] }), { status: 200 });
  }) as unknown as typeof fetch;
  const deps = { adaptersRoot, now: () => 1_000, resolveModel: async (base: string) => `engine:${base}`, engineEndpoint: async () => ({ baseUrl: "http://127.0.0.1:4000/v1", token: "t".repeat(32), generation: 1 }) as never, fetch: fetchImpl };
  return { dir, deps, calls, recordFile, runner: new BlindPanelRunner(join(dir, "panels.json")) };
}
const start = (dir: string) => blindPanelRequestSchemas[0].parse({ op: "startBlindPanel", adapterId: "law-adapter", promptsPath: join(dir, "prompts.jsonl"), promptedSystem: "Be careful.", count: 3 });

test("the runner asks the Engine for three arms, hides the mapping, and marks the adapter shipped only after a passing ranking", async () => {
  const s = await setup();
  try {
    assert.deepEqual(parsePanelPrompts('{"prompt":"a"}\nnot json\n{"messages":[{"role":"user","content":"b"}]}', 5), ["a", "b"]);
    const view = await s.runner.start(start(s.dir), s.deps, new AbortController().signal);
    assert.equal(view.items.length, 3);
    assert.ok(view.items.every((entry) => entry.arms === undefined));
    assert.equal(s.calls.length, 9);
    assert.ok(s.calls.every((call) => call.model === "engine:orvlet/tiny"));
    assert.equal(s.calls.filter((call) => call.lora).length, 3);
    assert.equal(s.calls.filter((call) => call.system).length, 3);
    assert.ok((await s.runner.list()).every((panel) => panel.items.every((entry) => entry.arms === undefined)));
    // Rank whichever label holds the adapter's answer first.
    const ranksFor = (text: string) => (text.startsWith("adapter") ? 1 : text.startsWith("prompted") ? 2 : 3);
    const judgements = view.items.map((entry) => ({
      promptId: entry.promptId,
      ranks: { A: ranksFor(entry.answers.A), B: ranksFor(entry.answers.B), C: ranksFor(entry.answers.C) },
      fabrications: { A: 0, B: 0, C: 0 },
    }));
    const judged = await s.runner.submit({ op: "submitBlindPanel", panelId: view.id, judgements }, s.deps);
    assert.equal(judged.result?.canShip, true);
    assert.ok(judged.items.every((entry) => entry.arms !== undefined), "the mapping is revealed after judging");
    const adapter = JSON.parse(await readFile(s.recordFile, "utf8")) as { shipped?: { panel: string }; lastBlindPanel: { canShip: boolean } };
    assert.equal(adapter.shipped?.panel, view.id);
    await assert.rejects(s.runner.submit({ op: "submitBlindPanel", panelId: view.id, judgements }, s.deps), /already judged/u);

    // A second panel where the adapter is ranked last removes the shipped mark.
    const second = await s.runner.start(start(s.dir), s.deps, new AbortController().signal);
    const worse = second.items.map((entry) => ({ promptId: entry.promptId, ranks: { A: 4 - ranksFor(entry.answers.A), B: 4 - ranksFor(entry.answers.B), C: 4 - ranksFor(entry.answers.C) }, fabrications: { A: 0, B: 0, C: 0 } }));
    const failed = await s.runner.submit({ op: "submitBlindPanel", panelId: second.id, judgements: worse }, s.deps);
    assert.equal(failed.result?.canShip, false);
    const after = JSON.parse(await readFile(s.recordFile, "utf8")) as { shipped?: unknown; lastBlindPanel: { canShip: boolean } };
    assert.equal(after.shipped, undefined);
    assert.equal(after.lastBlindPanel.canShip, false);
  } finally {
    await rm(s.dir, { recursive: true, force: true });
  }
});

test("a panel for an adapter the Engine does not list is refused before anything is stored", async () => {
  const s = await setup();
  try {
    await assert.rejects(s.runner.start({ ...start(s.dir), adapterId: "missing" }, s.deps, new AbortController().signal), /not in the library/u);
    assert.equal((await s.runner.list()).length, 0);
  } finally {
    await rm(s.dir, { recursive: true, force: true });
  }
});
