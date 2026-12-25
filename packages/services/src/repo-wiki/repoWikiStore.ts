// Host-owned wiki storage (specs/repo-wiki.md, "Storage"): one private JSON file per workspace
// under the app config dir, outside the repo. A missing, unreadable, or invalid file means "not
// built" — the wiki is regenerable, like the code map index.
import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import type { RepoWiki } from "@orvlet/shared/repo-wiki";
import type { RepoWikiRunSummary } from "@orvlet/shared/repo-wiki-host";
import { z } from "zod";
import { getAppConfigDir } from "#src/paths.js";

const WIKI_FILE = "wiki-v1.json";

const citationSchema = z.strictObject({
  path: z.string(),
  line: z.number(),
  symbol: z.string(),
});
const pageSchema = z.strictObject({
  id: z.string(),
  title: z.string(),
  status: z.enum(["done", "failed"]),
  body: z.string(),
  citations: z.array(citationSchema),
  diagram: z.string().optional(),
  warnings: z.array(z.string()),
  error: z.string().optional(),
  prose: z
    .strictObject({
      body: z.string(),
      model: z.string(),
      generatedAt: z.number(),
      language: z.string().optional(),
      grounding: z
        .strictObject({
          citations: z.number(),
          grounded: z.number(),
          ungrounded: z.array(z.string()),
          unknownPaths: z.array(z.string()),
        })
        .optional(),
    })
    .optional(),
});
const wikiSchema = z.strictObject({
  catalog: z.strictObject({
    groups: z.array(
      z.strictObject({
        id: z.string(),
        title: z.string(),
        files: z.array(z.string()),
        languages: z.record(z.string(), z.number()),
      }),
    ),
    excluded: z.array(z.strictObject({ path: z.string(), reason: z.string() })),
    totalFiles: z.number(),
  }),
  pages: z.array(pageSchema),
  // Older files always hold true; prose files hold false. Both validate.
  staticOnly: z.boolean(),
});
const proseRunSchema = z.strictObject({
  outcome: z.enum(["generated", "partial", "unavailable", "failed"]),
  pageIds: z.array(z.string()),
  model: z.string().optional(),
  generatedAt: z.number().optional(),
  detail: z.string().optional(),
  language: z.string().optional(),
  modelLocal: z.boolean().optional(),
  requested: z.boolean().optional(),
});
const runSummarySchema = z.strictObject({
  rebuildPageIds: z.array(z.string()),
  added: z.number(),
  changed: z.number(),
  removed: z.number(),
  unchanged: z.number(),
  finishedAt: z.number(),
  outcome: z.enum(["built", "unchanged"]),
  prose: proseRunSchema.optional(),
});
const recordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceKey: z.string().min(1),
  root: z.string().min(1),
  builtAt: z.number(),
  hashes: z.record(z.string(), z.string()),
  wiki: wikiSchema,
  lastRun: runSummarySchema,
});

export interface StoredRepoWiki {
  workspaceKey: string;
  root: string;
  builtAt: number;
  hashes: Record<string, string>;
  wiki: RepoWiki;
  lastRun: RepoWikiRunSummary;
}

export interface RepoWikiStore {
  readonly directory: string;
  folderFor(workspaceKey: string): string;
  fileFor(workspaceKey: string): string;
  /** The stored wiki record; undefined when missing, unreadable, or invalid. */
  read(workspaceKey: string): Promise<StoredRepoWiki | undefined>;
  write(record: StoredRepoWiki): Promise<void>;
  remove(workspaceKey: string): Promise<void>;
}

export function getDefaultRepoWikiDirectory(): string {
  return join(getAppConfigDir(), "repo-wiki");
}

export function createRepoWikiStore(
  directory: string = getDefaultRepoWikiDirectory(),
): RepoWikiStore {
  const folderFor = (workspaceKey: string): string =>
    join(directory, createHash("sha256").update(workspaceKey).digest("hex").slice(0, 32));
  const fileFor = (workspaceKey: string): string => join(folderFor(workspaceKey), WIKI_FILE);
  return {
    directory,
    folderFor,
    fileFor,
    async read(workspaceKey) {
      try {
        const parsed: unknown = JSON.parse(await readFile(fileFor(workspaceKey), "utf8"));
        const record = recordSchema.parse(parsed);
        if (record.workspaceKey !== workspaceKey) return undefined;
        return {
          workspaceKey: record.workspaceKey,
          root: record.root,
          builtAt: record.builtAt,
          hashes: record.hashes,
          wiki: record.wiki as RepoWiki,
          lastRun: record.lastRun,
        };
      } catch {
        return undefined;
      }
    },
    async write(record) {
      const path = fileFor(record.workspaceKey);
      const text = `${JSON.stringify({ schemaVersion: 1, ...record })}\n`;
      // Validate what we are about to persist so a bad in-memory shape never lands on disk.
      recordSchema.parse(JSON.parse(text));
      await withFileLock(path, async () => {
        await atomicWritePrivateTextFile(path, text);
      });
    },
    async remove(workspaceKey) {
      await rm(folderFor(workspaceKey), { recursive: true, force: true });
    },
  };
}
