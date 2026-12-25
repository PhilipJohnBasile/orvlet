/**
 * The conversation import ledger (specs/conversation-import-wizard.md, "Seventh slice"): one
 * durable record per imported source session, shared by the onboarding Sessions step (Claude
 * Code) and the conversation import wizard (every source), so one source session becomes at most
 * one task whichever path imported it, and the record survives Host restarts.
 *
 * `{app config dir}/conversation-import/ledger-v1.json`, mode 0600, written atomically under the
 * file lock and validated as a whole on every read. It holds identities and task ids only — no
 * message text, title or path of the source file. An unreadable or invalid file is treated as
 * empty for lookups and is never overwritten (a record is then not kept, and the import itself
 * still succeeds).
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import { createServiceLogger } from "#src/logger/serviceLogger.js";

const logger = createServiceLogger("conversationImport.ledger");

export const CONVERSATION_IMPORT_LEDGER_MAX_ENTRIES = 20_000;

const entrySchema = z
  .object({
    /** `<source>:<sessionId>` (see `conversationImportIdentity`). */
    identity: z.string().min(3).max(600),
    taskId: z.string().min(1).max(500),
    workspacePath: z.string().min(1).max(4096),
    workspaceIdentity: z.string().max(4096).optional(),
    via: z.enum(["sessions-step", "wizard"]),
    importedAt: z.number().int().nonnegative(),
  })
  .strict();
const fileSchema = z
  .object({ version: z.literal(1), entries: z.array(entrySchema).max(CONVERSATION_IMPORT_LEDGER_MAX_ENTRIES) })
  .strict();

export type ConversationImportLedgerEntry = z.infer<typeof entrySchema>;

export interface ConversationImportLedger {
  lookup(identity: string): Promise<ConversationImportLedgerEntry | undefined>;
  /** Replaces the identity's record (the newest import of a session is the task to reuse). */
  record(entry: ConversationImportLedgerEntry): Promise<void>;
}

export function conversationImportLedgerPath(appConfigDir: string): string {
  return join(appConfigDir, "conversation-import", "ledger-v1.json");
}

type ReadState = { entries: ConversationImportLedgerEntry[]; usable: boolean };

async function readState(path: string): Promise<ReadState> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { entries: [], usable: true };
    logger.warn(undefined, "The conversation import ledger could not be read; it is left as it is.");
    return { entries: [], usable: false };
  }
  try {
    const parsed = fileSchema.safeParse(JSON.parse(text) as unknown);
    if (parsed.success) return { entries: parsed.data.entries, usable: true };
  } catch {
    // Falls through to the invalid-file warning.
  }
  logger.warn(undefined, "The conversation import ledger is invalid; it is left as it is.");
  return { entries: [], usable: false };
}

export function createConversationImportLedger(options: { filePath: () => string }): ConversationImportLedger {
  return {
    async lookup(identity) {
      const { entries } = await readState(options.filePath());
      return entries.find((entry) => entry.identity === identity);
    },
    record(entry) {
      const path = options.filePath();
      const checked = entrySchema.parse(entry);
      return withFileLock(path, async () => {
        const current = await readState(path);
        if (!current.usable) return;
        const entries = current.entries.filter((item) => item.identity !== checked.identity);
        entries.push(checked);
        // Oldest records go first when the bounded ledger is full.
        const kept = entries.slice(-CONVERSATION_IMPORT_LEDGER_MAX_ENTRIES);
        await atomicWritePrivateTextFile(
          path,
          `${JSON.stringify(fileSchema.parse({ version: 1, entries: kept }))}\n`,
        );
      });
    },
  };
}
