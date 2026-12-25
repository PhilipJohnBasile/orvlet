// Run with: pnpm exec tsx --test packages/services/test/learningDecks.test.ts
// Saved flashcard decks on the Local Host (specs/guided-study.md, "Flashcard decks"): source checks,
// editing, practice progress, resumable shuffle, task isolation, deleted sources and reminders.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { shuffledOrder, type DeckCreateInput } from "@orvlet/shared/learning-decks";
import { createDeckStore } from "../src/learning/deckStore.js";
import { createDeckService, type DeckReminderPort } from "../src/learning/deckService.js";

const SAMPLE = "Photosynthesis turns light, water and carbon dioxide into sugar and oxygen.\nChlorophyll absorbs mostly blue and red light.\n";

async function withProject(run: (paths: { root: string; data: string; project: string }) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-decks-"));
  try {
    const project = join(root, "project");
    await mkdir(join(project, "notes"), { recursive: true });
    await writeFile(join(project, "notes", "plants.txt"), SAMPLE);
    await writeFile(join(root, "outside.txt"), "secret");
    await run({ root, data: join(root, "data"), project });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function fakeReminders() {
  const automations = new Map<string, { enabled: boolean; targetTaskId: string; prompt: string; cronExpr: string }>();
  let next = 0;
  const port: DeckReminderPort = {
    async create(params) {
      const automationId = `auto-${++next}`;
      automations.set(automationId, { enabled: true, targetTaskId: params.targetTaskId, prompt: params.prompt, cronExpr: params.cronExpr });
      return { automationId };
    },
    async setEnabled(params) {
      const entry = automations.get(params.automationId);
      if (!entry) throw new Error("Automation not found");
      entry.enabled = params.enabled;
    },
    async delete(params) {
      if (!automations.delete(params.automationId)) throw new Error("Automation not found");
    },
    async list() {
      return [...automations].map(([automationId, entry]) => ({ automationId, enabled: entry.enabled }));
    },
  };
  return { port, automations };
}

const deckInput: DeckCreateInput = {
  title: "Plants",
  sources: [{ id: "plants", label: "Plant notes", path: "notes/plants.txt" }],
  cards: [
    { id: "c1", front: "What does photosynthesis make?", back: "Sugar and oxygen", source: "plants", quote: "into sugar and oxygen" },
    { id: "c2", front: "Which light does chlorophyll absorb?", back: "Mostly blue and red", source: "plants", quote: "absorbs mostly blue and red light" },
    { id: "c3", front: "What gas goes in?", back: "Carbon dioxide" },
  ],
};

test("a deck saved from a project source keeps citations and survives a new Host", async () => {
  await withProject(async ({ data, project }) => {
    const service = createDeckService({ decks: createDeckStore(() => data) });
    const ref = { workspacePath: project, taskId: "task-a" };
    const deck = await service.createDeck({ ...ref, deck: deckInput });
    assert.match(deck.id, /^deck-[a-f0-9]{16}$/u);
    assert.deepEqual(deck.sources, [{ id: "plants", label: "Plant notes", path: "notes/plants.txt", status: "ok" }]);
    assert.equal(deck.cards[0]!.quote, "into sugar and oxygen");
    assert.deepEqual(deck.progress.order, ["c1", "c2", "c3"]);
    const file = join(data, "learning", "decks", `${deck.id}.json`);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const stored = JSON.parse(await readFile(file, "utf8"));
    assert.match(stored.sources[0].sha256, /^[a-f0-9]{64}$/u);
    assert.equal(stored.sources[0].size, Buffer.byteLength(SAMPLE));

    const restarted = createDeckService({ decks: createDeckStore(() => data) });
    assert.deepEqual((await restarted.listDecks(ref)).decks.map((entry) => [entry.title, entry.cards]), [["Plants", 3]]);
    assert.deepEqual(await restarted.getDeck({ ...ref, deckId: deck.id }), deck);
  });
});

test("sources outside the project, missing files, links out and bad paths are refused", async () => {
  await withProject(async ({ root, data, project }) => {
    const service = createDeckService({ decks: createDeckStore(() => data) });
    const ref = { workspacePath: project, taskId: "t" };
    const withPath = (path: string) => ({ ...deckInput, sources: [{ id: "plants", label: "Plant notes", path }] });
    await assert.rejects(service.createDeck({ ...ref, deck: withPath("../outside.txt") }), /relative path inside the project/u);
    await assert.rejects(service.createDeck({ ...ref, deck: withPath("/etc/hosts") }), /relative path inside the project/u);
    await assert.rejects(service.createDeck({ ...ref, deck: withPath("notes/none.txt") }), /not a readable file inside this project/u);
    await symlink(join(root, "outside.txt"), join(project, "notes", "link.txt"));
    await assert.rejects(service.createDeck({ ...ref, deck: withPath("notes/link.txt") }), /not a readable file inside this project/u);
    await assert.rejects(service.createDeck({ ...ref, deck: withPath("notes") }), /not a readable file/u);
    await assert.rejects(
      service.createDeck({ ...ref, deck: { ...deckInput, cards: [{ id: "x", front: "a", back: "b", source: "nope" }] } }),
      /cards\.0\.source/u,
    );
    await assert.rejects(
      service.createDeck({ ...ref, deck: { ...deckInput, cards: [{ id: "x", front: "a", back: "b", quote: "q" }] } }),
      /quote needs its source/u,
    );
    await assert.rejects(service.createDeck({ workspacePath: project, workspaceIdentity: "remote:host", taskId: "t", deck: deckInput }), /local projects only/u);
    assert.deepEqual(await readdir(join(data, "learning", "decks")).catch(() => []), []);
  });
});

test("cards can be edited, added and deleted; outcomes, shuffle and position resume after restart", async () => {
  await withProject(async ({ data, project }) => {
    const ref = { workspacePath: project, taskId: "task-a" };
    let service = createDeckService({ decks: createDeckStore(() => data) });
    const { id: deckId } = await service.createDeck({ ...ref, deck: deckInput });
    const at = { ...ref, deckId };
    let deck = await service.saveDeckCard({ ...at, card: { id: "c3", front: "What gas goes in?", back: "CO2 (carbon dioxide)" } });
    assert.equal(deck.cards[2]!.back, "CO2 (carbon dioxide)");
    deck = await service.saveDeckCard({ ...at, card: { id: "card-4", front: "What gas comes out?", back: "Oxygen" } });
    assert.deepEqual(deck.progress.order, ["c1", "c2", "c3", "card-4"], "a new card joins the end");
    await assert.rejects(service.saveDeckCard({ ...at, card: { id: "c9", front: "x", back: "y", source: "gone" } }), /source this deck does not have/u);

    deck = await service.recordDeckPractice({ ...at, cardId: "c1", outcome: "known" });
    deck = await service.recordDeckPractice({ ...at, cardId: "c2", outcome: "missed" });
    assert.equal(deck.progress.position, 2);
    assert.deepEqual([deck.progress.known, deck.progress.missed], [1, 1]);

    deck = await service.shuffleDeck(at);
    const shuffled = deck.progress.order;
    assert.equal(deck.progress.position, 0);
    assert.equal(deck.progress.shuffled, true);
    assert.deepEqual([...shuffled].sort(), ["c1", "c2", "c3", "card-4"]);
    assert.deepEqual(deck.progress.results, { c1: "known", c2: "missed" }, "marks survive a shuffle");
    deck = await service.recordDeckPractice({ ...at, cardId: shuffled[0]!, outcome: "known" });

    service = createDeckService({ decks: createDeckStore(() => data) });
    deck = await service.getDeck(at);
    assert.deepEqual(deck.progress.order, shuffled, "the shuffled order is restored");
    assert.equal(deck.progress.position, 1, "practice resumes at the next card");

    deck = await service.deleteDeckCard({ ...at, cardId: shuffled[0]! });
    assert.equal(deck.progress.position, 0, "deleting a practiced card keeps the place");
    assert.equal(deck.progress.order.includes(shuffled[0]!), false);
    assert.equal(Object.hasOwn(deck.progress.results, shuffled[0]!), false);
    deck = await service.restartDeckPractice({ ...at, clearResults: true });
    assert.deepEqual([deck.progress.position, deck.progress.known, deck.progress.missed], [0, 0, 0]);
    deck = await service.renameDeck({ ...at, title: "  Plant   biology " });
    assert.equal(deck.title, "Plant biology");
  });
});

test("another task, another project or an unknown id never sees a deck", async () => {
  await withProject(async ({ data, project, root }) => {
    const service = createDeckService({ decks: createDeckStore(() => data) });
    const ref = { workspacePath: project, taskId: "task-a" };
    const { id: deckId } = await service.createDeck({ ...ref, deck: deckInput });
    const other = { workspacePath: project, taskId: "task-b", deckId };
    await assert.rejects(service.getDeck(other), /no such deck in this task/u);
    await assert.rejects(service.recordDeckPractice({ ...other, cardId: "c1", outcome: "known" }), /no such deck in this task/u);
    await assert.rejects(service.deleteDeck(other), /no such deck in this task/u);
    await assert.rejects(service.getDeck({ workspacePath: join(root, "elsewhere"), taskId: "task-a", deckId }), /no such deck/u);
    await assert.rejects(service.getDeck({ ...ref, workspaceIdentity: "identity-x", deckId }), /no such deck/u, "same path, other identity");
    await assert.rejects(service.getDeck({ ...ref, deckId: "../../learner-profile-v1" }), /no such deck/u);
    await assert.rejects(service.getDeck({ ...ref, deckId: "deck-0000000000000000" }), /no such deck/u);
    assert.deepEqual((await service.listDecks({ workspacePath: project, taskId: "task-b" })).decks, []);
    assert.equal((await service.getDeck({ ...ref, deckId })).cards.length, 3);
  });
});

test("a deleted source withholds its quotes; removing a source drops them from the file", async () => {
  await withProject(async ({ data, project }) => {
    const service = createDeckService({ decks: createDeckStore(() => data) });
    const ref = { workspacePath: project, taskId: "task-a" };
    const { id: deckId } = await service.createDeck({ ...ref, deck: deckInput });
    await writeFile(join(project, "notes", "plants.txt"), `${SAMPLE}More.\n`);
    let deck = await service.getDeck({ ...ref, deckId });
    assert.equal(deck.sources[0]!.status, "changed");
    assert.equal(deck.cards[0]!.quote, "into sugar and oxygen", "a changed source still shows its saved quote");
    await rm(join(project, "notes", "plants.txt"));
    deck = await service.getDeck({ ...ref, deckId });
    assert.equal(deck.sources[0]!.status, "missing");
    assert.equal(deck.cards[0]!.sourceStatus, "missing");
    assert.equal(deck.cards[0]!.quote, undefined, "the excerpt is withheld");
    assert.equal(JSON.stringify(deck).includes("into sugar and oxygen"), false);
    deck = await service.removeDeckSource({ ...ref, deckId, sourceId: "plants" });
    assert.deepEqual(deck.sources, []);
    assert.ok(deck.cards.every((card) => card.source === undefined && card.quote === undefined));
    const stored = await readFile(join(data, "learning", "decks", `${deckId}.json`), "utf8");
    assert.equal(stored.includes("into sugar and oxygen"), false, "removed quotes are gone from the file");
    assert.equal(deck.cards[0]!.back, "Sugar and oxygen", "the learner's cards stay");
  });
});

test("practice reminders use the scheduler port: bound to the deck's task, paused, cancelled, deleted with the deck", async () => {
  await withProject(async ({ data, project }) => {
    const { port, automations } = fakeReminders();
    const service = createDeckService({ decks: createDeckStore(() => data), reminders: port });
    const ref = { workspacePath: project, taskId: "task-a" };
    const { id: deckId } = await service.createDeck({ ...ref, deck: deckInput });
    let deck = await service.scheduleDeckReminder({ ...ref, deckId, cron: "0 18 * * *" });
    assert.deepEqual(deck.reminder, { automationId: "auto-1", cron: "0 18 * * *", state: "active" });
    const automation = automations.get("auto-1")!;
    assert.equal(automation.targetTaskId, "task-a");
    assert.match(automation.prompt, new RegExp(`deck "Plants" \\(3 cards, ${deckId}\\)`, "u"));
    assert.equal(automation.prompt.includes("Sugar and oxygen"), false, "card contents are not sent");
    await assert.rejects(service.scheduleDeckReminder({ ...ref, deckId, cron: "0 9 * * *" }), /already has a reminder/u);
    assert.equal(automations.size, 1, "no second reminder");

    deck = await service.setDeckReminderPaused({ ...ref, deckId, paused: true });
    assert.equal(deck.reminder?.state, "paused");
    assert.equal(automations.get("auto-1")!.enabled, false);
    deck = await service.setDeckReminderPaused({ ...ref, deckId, paused: false });
    assert.equal(deck.reminder?.state, "active");

    deck = await service.cancelDeckReminder({ ...ref, deckId });
    assert.equal(deck.reminder, undefined);
    assert.equal(automations.size, 0);

    await service.scheduleDeckReminder({ ...ref, deckId, cron: "30 7 * * 1-5" });
    automations.delete("auto-2"); // removed from the Automations view
    assert.equal((await service.getDeck({ ...ref, deckId })).reminder?.state, "gone");
    await service.cancelDeckReminder({ ...ref, deckId });

    await service.scheduleDeckReminder({ ...ref, deckId, cron: "0 10 * * 0" });
    const deleted = await service.deleteDeck({ ...ref, deckId });
    assert.deepEqual(deleted, { deleted: true, reminderCancelled: true });
    assert.equal(automations.size, 0, "deleting the deck cancels its reminder");
    await assert.rejects(service.getDeck({ ...ref, deckId }), /no such deck/u);
  });
});

test("a damaged deck file is preserved and reported", async () => {
  await withProject(async ({ data, project }) => {
    const service = createDeckService({ decks: createDeckStore(() => data) });
    const ref = { workspacePath: project, taskId: "task-a" };
    const { id: deckId } = await service.createDeck({ ...ref, deck: deckInput });
    const file = join(data, "learning", "decks", `${deckId}.json`);
    await writeFile(file, "{broken");
    assert.deepEqual(await service.listDecks(ref), { decks: [], damaged: 1 });
    await assert.rejects(service.getDeck({ ...ref, deckId }), /preserved/u);
    await assert.rejects(service.shuffleDeck({ ...ref, deckId }), /preserved/u);
    assert.equal(await readFile(file, "utf8"), "{broken");
  });
});

test("the seeded shuffle is a reproducible permutation", () => {
  const ids = Array.from({ length: 20 }, (_, index) => `c${index}`);
  assert.deepEqual(shuffledOrder(ids, 42), shuffledOrder(ids, 42));
  assert.notDeepEqual(shuffledOrder(ids, 42), ids);
  assert.deepEqual([...shuffledOrder(ids, 7)].sort(), [...ids].sort());
});
