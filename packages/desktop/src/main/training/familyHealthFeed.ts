/**
 * The model family health board's feed folder (row 2918, specs/model-family-health-board-row2918.md): `<data>/family-health/`
 * with `trending/`, `receipts/` and `comparators/`. The board is rebuilt from whatever is there each time it is opened;
 * importing copies recognised files in (never overwriting a different file) and refuses anything else with its reason.
 * Async IO only; nothing is fetched and nothing leaves this Mac.
 */
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  buildFamilyHealthBoard,
  classifyFeedFile,
  comparatorFeedSchema,
  familyReceiptSchema,
  trendingFeedSchema,
  type ComparatorFeed,
  type FamilyHealthBoard,
  type FamilyReceiptFeed,
  type FeedKind,
  type TrendingFeed,
} from "@orvlet/shared";

const FOLDERS: Record<FeedKind, string> = { trending: "trending", receipt: "receipts", comparator: "comparators" };
const MAX_FILE_BYTES = 8 * 1024 * 1024;

async function readJson(path: string): Promise<unknown> {
  const info = await stat(path);
  if (!info.isFile()) throw new Error("It is not a file.");
  if (info.size > MAX_FILE_BYTES) throw new Error("It is larger than 8 MB.");
  return JSON.parse(await readFile(path, "utf8"));
}

export class FamilyHealthFeed {
  constructor(readonly folder: string) {}

  async board(): Promise<FamilyHealthBoard> {
    const trending: TrendingFeed[] = [];
    const receipts: FamilyReceiptFeed[] = [];
    const comparators: ComparatorFeed[] = [];
    for (const kind of Object.keys(FOLDERS) as FeedKind[]) {
      const directory = join(this.folder, FOLDERS[kind]);
      for (const name of (await readdir(directory).catch(() => [])).filter((entry) => entry.endsWith(".json")).sort()) {
        try {
          const value = await readJson(join(directory, name));
          if (kind === "trending") trending.push(trendingFeedSchema.parse(value));
          else if (kind === "receipt") receipts.push(familyReceiptSchema.parse(value));
          else comparators.push(comparatorFeedSchema.parse(value));
        } catch { /* a file edited into something unreadable is skipped, not fatal */ }
      }
    }
    return buildFamilyHealthBoard({ trending, receipts, comparators });
  }

  async import(paths: readonly string[]): Promise<{ imported: string[]; refused: { path: string; reason: string }[] }> {
    const imported: string[] = [];
    const refused: { path: string; reason: string }[] = [];
    for (const path of paths) {
      try {
        const value = await readJson(path);
        const kind = classifyFeedFile(value);
        if (!kind) throw new Error("It is not a trending snapshot, a family receipt or a comparator receipt.");
        const text = await readFile(path);
        const hash = createHash("sha256").update(text).digest("hex").slice(0, 12);
        const directory = join(this.folder, FOLDERS[kind.kind]);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const target = join(directory, `${kind.at.slice(0, 10)}-${basename(path).replace(/[^A-Za-z0-9._-]/gu, "_").replace(/\.json$/u, "")}-${hash}.json`);
        await copyFile(path, target);
        imported.push(`${kind.kind}: ${basename(path)}`);
      } catch (error) {
        refused.push({ path, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    return { imported, refused };
  }
}
