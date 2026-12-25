// Saved flashcard decks (specs/guided-study.md, "Flashcard decks"): one private JSON file per deck
// under `{dataRoot}/learning/decks/`, written atomically under that file's lock. A damaged file is
// reported and preserved, never rewritten.
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { deckFileSchema, deckIdSchema, type DeckFile } from "@orvlet/shared/learning-decks";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";

export interface DeckStore {
  /** Every readable deck; damaged files are skipped and counted. */
  list(): Promise<{ decks: DeckFile[]; damaged: number }>;
  read(deckId: string): Promise<DeckFile | null>;
  /** Creates a deck file; fails when the id exists. */
  create(deck: DeckFile): Promise<void>;
  /** Reads, changes and writes under the file lock; `null` from `change` deletes the file. */
  update(deckId: string, change: (current: DeckFile | null) => Promise<DeckFile | null> | DeckFile | null): Promise<DeckFile | null>;
}

async function readDeck(path: string): Promise<DeckFile | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("The deck could not be read.", { cause: error });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error("The deck file is not valid JSON; the original file was preserved.", { cause: error });
  }
  const parsed = deckFileSchema.safeParse(raw);
  if (!parsed.success) throw new Error("The deck file format is unsupported; the original file was preserved.");
  return parsed.data;
}

export function createDeckStore(dataRoot: () => string): DeckStore {
  const directory = () => join(dataRoot(), "learning", "decks");
  const pathOf = (deckId: string) => {
    if (!deckIdSchema.safeParse(deckId).success) throw new Error("There is no such deck in this task.");
    return join(directory(), `${deckId}.json`);
  };
  const write = (path: string, deck: DeckFile) =>
    atomicWritePrivateTextFile(path, `${JSON.stringify(deckFileSchema.parse(deck), null, 2)}\n`);
  return {
    async list() {
      const names = await readdir(directory()).catch(() => [] as string[]);
      const decks: DeckFile[] = [];
      let damaged = 0;
      for (const name of names.sort()) {
        if (!name.endsWith(".json") || !deckIdSchema.safeParse(name.slice(0, -5)).success) continue;
        const deck = await readDeck(join(directory(), name)).catch(() => {
          damaged++;
          return null;
        });
        if (deck && deck.id === name.slice(0, -5)) decks.push(deck);
      }
      return { decks, damaged };
    },
    read: (deckId) => readDeck(pathOf(deckId)),
    async create(deck) {
      const path = pathOf(deck.id);
      await withFileLock(path, async () => {
        if (await readDeck(path)) throw new Error("A deck with this id already exists.");
        await write(path, deck);
      });
    },
    async update(deckId, change) {
      const path = pathOf(deckId);
      return withFileLock(path, async () => {
        const next = await change(await readDeck(path));
        if (next === null) await rm(path, { force: true });
        else await write(path, next);
        return next;
      });
    },
  };
}
