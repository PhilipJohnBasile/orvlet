// Durable pull request watch records and settings (specs/pull-request-watch.md "Ownership").
// One private JSON file; every change is a read-modify-write under the shared file lock, so
// several Local Hosts (one per window) serialize their writes and lease checks.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  atomicWritePrivateTextFile,
  backupCorruptFile,
  withFileLock,
} from "@orvlet/shared/node";
import {
  clampPullRequestWatchSettings,
  PULL_REQUEST_WATCH_DEFAULT_SETTINGS,
  type PullRequestWatchRecord,
  type PullRequestWatchSettings,
} from "@orvlet/shared";
import { z } from "zod";
import { getOrvletDataRootDir } from "#src/paths.js";

const signalSchema = z.looseObject({
  attempts: z.number().int().nonnegative(),
  sentSignatures: z.array(z.string()).max(50),
  exhausted: z.boolean(),
  lastSentAt: z.number().optional(),
});

const recordSchema = z.looseObject({
  watchId: z.string().min(1),
  taskId: z.string().min(1),
  workspacePath: z.string().min(1),
  workspaceIdentity: z.string().optional(),
  workspaceKey: z.string().min(1),
  repository: z.looseObject({ host: z.string(), owner: z.string(), repo: z.string() }),
  number: z.number().int().positive(),
  url: z.string(),
  title: z.string(),
  headRefName: z.string(),
  baseRefName: z.string(),
  reactions: z.looseObject({
    fixFailingCi: z.boolean(),
    addressReviewComments: z.boolean(),
    resolveMergeConflicts: z.boolean(),
  }),
  autoMerge: z.looseObject({
    enabled: z.boolean(),
    method: z.enum(["merge", "squash", "rebase"]),
  }),
  signals: z.looseObject({ ci: signalSchema, conflict: signalSchema, review: signalSchema }),
  reviewCursor: z.number().int().nonnegative(),
  paused: z
    .object({
      reason: z.enum(["error", "merged", "closed", "user"]),
      message: z.string(),
      at: z.number(),
    })
    .optional(),
  mergeOffer: z
    .object({
      headSha: z.string(),
      method: z.enum(["merge", "squash", "rebase"]),
      offeredAt: z.number(),
    })
    .optional(),
  declinedMergeHead: z.string().optional(),
  // specs/task-quick-actions.md §2; older files have no field (off).
  autoArchive: z
    .object({
      enabled: z.boolean(),
      state: z.enum(["pending", "claimed", "done"]).optional(),
      outcome: z
        .enum(["archived", "skipped-running", "skipped-dirty", "skipped-scheduled", "task-missing", "failed"])
        .optional(),
      at: z.number().optional(),
    })
    .optional()
    .catch(undefined),
  lastError: z.string().optional(),
  lastFollowUp: z
    .object({
      kind: z.enum(["ci", "conflict", "review"]),
      signature: z.string(),
      at: z.number(),
    })
    .optional(),
  lease: z.looseObject({ hostId: z.string(), expiresAt: z.number() }).optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const fileSchema = z.looseObject({
  schemaVersion: z.literal(1),
  settings: z
    .object({
      pollIntervalSeconds: z.number(),
      maxAttempts: z.number(),
      autoArchiveOnPrEnd: z.boolean(),
      webhookPort: z.number(),
    })
    .partial()
    .optional(),
  watches: z.array(recordSchema),
});

export interface PullRequestWatchStoreState {
  settings: PullRequestWatchSettings;
  watches: PullRequestWatchRecord[];
}

export interface PullRequestWatchStore {
  read(): Promise<PullRequestWatchStoreState>;
  /** Applies `change` to the current state under the file lock and writes the result. */
  mutate<T>(change: (state: PullRequestWatchStoreState) => T): Promise<T>;
}

export function getDefaultPullRequestWatchStorePath(): string {
  return join(getOrvletDataRootDir(), "pull-request-watch", "watches-v1.json");
}

function emptyState(): PullRequestWatchStoreState {
  return { settings: { ...PULL_REQUEST_WATCH_DEFAULT_SETTINGS }, watches: [] };
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

interface StoredStateRead {
  state: PullRequestWatchStoreState;
  /** Top-level and settings keys this build does not know; written back unchanged. */
  extraTopLevel: Record<string, unknown>;
  extraSettings: Record<string, unknown>;
  /** Set when the file could not be read; a write replaces it only after a backup exists. */
  corrupt?: { backupPath: string | null };
}

const KNOWN_TOP_LEVEL_KEYS = new Set(["schemaVersion", "settings", "watches"]);
const KNOWN_SETTINGS_KEYS = new Set(["pollIntervalSeconds", "maxAttempts", "autoArchiveOnPrEnd", "webhookPort"]);

function pickUnknown(value: unknown, known: ReadonlySet<string>): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([key]) => !known.has(key)));
}

export function createPullRequestWatchStore(options?: {
  filePath?: string;
  onCorrupt?: (backupPath: string | null, error: unknown) => void;
  /** Test seam; defaults to the shared content-addressed backup. */
  backupCorruptFile?: (filePath: string) => Promise<string>;
}): PullRequestWatchStore {
  const filePath = options?.filePath ?? getDefaultPullRequestWatchStorePath();
  const backup = options?.backupCorruptFile ?? backupCorruptFile;

  async function readStored(): Promise<StoredStateRead> {
    let content: string;
    try {
      content = await readFile(filePath, "utf8");
    } catch (error) {
      if (isMissingFileError(error)) return { state: emptyState(), extraTopLevel: {}, extraSettings: {} };
      throw error;
    }
    try {
      const raw: unknown = JSON.parse(content);
      const parsed = fileSchema.parse(raw);
      return {
        state: {
          settings: clampPullRequestWatchSettings(parsed.settings),
          watches: parsed.watches as PullRequestWatchRecord[],
        },
        extraTopLevel: pickUnknown(raw, KNOWN_TOP_LEVEL_KEYS),
        extraSettings: pickUnknown((raw as { settings?: unknown }).settings, KNOWN_SETTINGS_KEYS),
      };
    } catch (error) {
      const backupPath = await backup(filePath).catch(() => null);
      options?.onCorrupt?.(backupPath, error);
      return { state: emptyState(), extraTopLevel: {}, extraSettings: {}, corrupt: { backupPath } };
    }
  }

  return {
    read: async () => (await readStored()).state,
    async mutate(change) {
      return await withFileLock(filePath, async () => {
        const stored = await readStored();
        if (stored.corrupt && stored.corrupt.backupPath === null) {
          // Never replace a file that could not be read and could not be copied aside.
          throw new Error(
            "Pull request watches were not saved: the watch file could not be read or backed up, so it was left unchanged.",
          );
        }
        const { state } = stored;
        const result = change(state);
        await atomicWritePrivateTextFile(
          filePath,
          `${JSON.stringify(
            {
              ...stored.extraTopLevel,
              schemaVersion: 1,
              settings: { ...stored.extraSettings, ...state.settings },
              watches: state.watches,
            },
            null,
            2,
          )}\n`,
        );
        return result;
      });
    },
  };
}

/** In-memory store for tests. */
export function createMemoryPullRequestWatchStore(
  initial?: Partial<PullRequestWatchStoreState>,
): PullRequestWatchStore {
  let state: PullRequestWatchStoreState = {
    ...emptyState(),
    ...initial,
  };
  const clone = (value: PullRequestWatchStoreState) =>
    JSON.parse(JSON.stringify(value)) as PullRequestWatchStoreState;
  let tail: Promise<unknown> = Promise.resolve();
  return {
    async read() {
      return clone(state);
    },
    mutate(change) {
      const next = tail.then(() => {
        const working = clone(state);
        const result = change(working);
        state = working;
        return result;
      });
      tail = next.catch(() => {});
      return next;
    },
  };
}
