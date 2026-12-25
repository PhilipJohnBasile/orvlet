// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Persistent lookaside draft cache (specs/orvlet-engine-hybrid-moe-lookaside.md §2).
 *
 * SQLite at `<workspace>/.orvlet/lookaside.sqlite`, opt-in per workspace. This adapter is the only
 * place that touches disk; selection is the pure `../engine-lookaside.js` module. A disabled,
 * corrupt, wrong-workspace or over-budget store behaves as absent: queries return nothing, writes
 * are no-ops, and no caller ever sees a thrown storage error.
 */
import { chmodSync, mkdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

import {
  chooseLookasideProposal,
  deriveLookasideNGrams,
  isLookasideWriteProvenance,
  lookasideNGramHash,
  normalizeLookasideTokens,
  LOOKASIDE_DEFAULT_MAX_BYTES,
  LOOKASIDE_DEFAULT_MAX_NGRAMS,
  LOOKASIDE_DEFAULT_MAX_SNIPPETS,
  LOOKASIDE_MAX_CONTINUATION_TOKENS,
  LOOKASIDE_MAX_INGEST_TOKENS,
  LOOKASIDE_MAX_MATCH_TOKENS,
  LOOKASIDE_MAX_SNIPPET_CHARS,
  LOOKASIDE_MIN_MATCH_TOKENS,
  type LookasideNGramRow,
  type LookasideProposal,
  type LookasideProposalPort,
} from "../engine-lookaside.js";
import { sha256HexPure } from "../quality-canons.js";
import {
  clampLookasideInteger,
  enforceLookasideBounds,
  LOOKASIDE_DATABASE_FILE,
  LOOKASIDE_DIRECTORY_NAME,
  LOOKASIDE_SCHEMA,
  LOOKASIDE_SCHEMA_VERSION,
  LookasideUnavailableError,
  normalizeLookasideLanguage,
  parseLookasideRow,
  readLookasideCount,
  readLookasideMeta,
  MINIMUM_MAX_BYTES,
  type LookasideUnavailableReason,
} from "./engineLookasideStoreSupport.js";

export { LOOKASIDE_DATABASE_FILE, LOOKASIDE_DIRECTORY_NAME, LOOKASIDE_SCHEMA_VERSION } from "./engineLookasideStoreSupport.js";
export type { LookasideUnavailableReason } from "./engineLookasideStoreSupport.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
type Database = import("node:sqlite").DatabaseSync;

import type { LookasideWriteRefusal, LookasideStoreStatus, LookasideWriteResult, LookasideRecordInput, LookasideQueryInput, OpenLookasideStoreOptions } from "./engineLookasideStoreTypes.js";
export type { LookasideWriteRefusal, LookasideStoreStatus, LookasideWriteResult, LookasideRecordInput, LookasideQueryInput, OpenLookasideStoreOptions } from "./engineLookasideStoreTypes.js";

/**
 * One workspace's lookaside store. Open with `openLookasideStore`; all methods are synchronous
 * after open because `node:sqlite` is synchronous and the engine calls in the decode loop.
 */
export class LookasideStore implements LookasideProposalPort {
  readonly path: string;
  readonly maxBytes: number;
  readonly maxNgrams: number;
  readonly maxSnippets: number;
  private readonly enabledFlag: boolean;
  private readonly workspaceKey: string;
  private readonly tokenizerRevision?: string;
  private readonly now: () => number;
  private db: Database | null = null;
  private unavailableReason: LookasideUnavailableReason | null = null;

  constructor(options: OpenLookasideStoreOptions) {
    const root = typeof options.workspaceRoot === "string" ? options.workspaceRoot.trim() : "";
    this.path = root ? join(resolve(root), LOOKASIDE_DIRECTORY_NAME, options.partitionKey
      ? `lookaside-${sha256HexPure(options.partitionKey)}.sqlite` : LOOKASIDE_DATABASE_FILE) : "";
    this.workspaceKey = root ? sha256HexPure(options.workspaceIdentity?.trim() || resolve(root)) : "";
    this.tokenizerRevision = options.tokenizerRevision;
    this.enabledFlag = options.enabled === true;
    this.now = options.now ?? Date.now;
    this.maxBytes = Math.max(MINIMUM_MAX_BYTES, Math.trunc(options.maxBytes ?? LOOKASIDE_DEFAULT_MAX_BYTES));
    this.maxNgrams = Math.max(1, Math.trunc(options.maxNgrams ?? LOOKASIDE_DEFAULT_MAX_NGRAMS));
    this.maxSnippets = Math.max(1, Math.trunc(options.maxSnippets ?? LOOKASIDE_DEFAULT_MAX_SNIPPETS));
  }

  get enabled(): boolean {
    return this.enabledFlag;
  }

  get available(): boolean {
    return this.db !== null;
  }

  /** Opens the database. Never throws; a bad file leaves the store unavailable. */
  async open(): Promise<void> {
    if (!this.enabledFlag) {
      this.unavailableReason = "disabled";
      return;
    }
    if (!this.path) {
      this.unavailableReason = "unavailable";
      return;
    }
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    } catch {
      this.unavailableReason = "unavailable";
      return;
    }
    let db: Database | null = null;
    try {
      db = new DatabaseSync(this.path);
      this.db = db;
      db.exec("PRAGMA journal_mode = DELETE");
      db.exec("PRAGMA synchronous = NORMAL");
      db.exec("PRAGMA trusted_schema = OFF");
      db.exec("PRAGMA foreign_keys = ON");
      db.exec("PRAGMA busy_timeout = 2000");
      db.exec("PRAGMA secure_delete = ON");
      db.exec(LOOKASIDE_SCHEMA);
      this.verifyIdentity(db);
      chmodSync(this.path, 0o600);
      this.unavailableReason = null;
    } catch (error) {
      if (db) {
        try {
          db.close();
        } catch {
          // The open failure is the outcome; a close failure adds nothing.
        }
      }
      this.db = null;
      this.unavailableReason = error instanceof LookasideUnavailableError ? error.reason : "corrupt";
    }
  }

  private verifyIdentity(db: Database): void {
    const version = readLookasideMeta(db, "schema_version");
    const workspace = readLookasideMeta(db, "workspace_key");
    if (version === undefined || workspace === undefined) {
      // A fresh database has no meta and no rows. Rows without meta are a foreign schema, not ours.
      if (readLookasideCount(db, "snippets") > 0 || readLookasideCount(db, "ngrams") > 0) {
        throw new LookasideUnavailableError("schema_mismatch");
      }
      const insert = db.prepare("INSERT INTO lookaside_meta(key, value) VALUES(?, ?)");
      db.exec("BEGIN IMMEDIATE");
      try {
        insert.run("schema_version", String(LOOKASIDE_SCHEMA_VERSION));
        insert.run("workspace_key", this.workspaceKey);
        if (this.tokenizerRevision) insert.run("tokenizer_revision", this.tokenizerRevision);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return;
    }
    if (version !== String(LOOKASIDE_SCHEMA_VERSION)) throw new LookasideUnavailableError("schema_mismatch");
    if (workspace !== this.workspaceKey) throw new LookasideUnavailableError("workspace_mismatch");
    if (readLookasideMeta(db, "tokenizer_revision") !== this.tokenizerRevision) {
      throw new LookasideUnavailableError("tokenizer_mismatch");
    }
  }

  status(): LookasideStoreStatus {
    const base = {
      enabled: this.enabledFlag,
      path: this.path,
      maxBytes: this.maxBytes,
      maxNgrams: this.maxNgrams,
      maxSnippets: this.maxSnippets,
    };
    if (!this.db) {
      return {
        ...base,
        available: false,
        reason: this.unavailableReason ?? (this.enabledFlag ? "closed" : "disabled"),
        snippets: 0,
        ngrams: 0,
        bytes: 0,
      };
    }
    try {
      return {
        ...base,
        available: true,
        snippets: readLookasideCount(this.db, "snippets"),
        ngrams: readLookasideCount(this.db, "ngrams"),
        bytes: this.fileBytes(),
      };
    } catch {
      this.fail("corrupt");
      return { ...base, available: false, reason: "corrupt", snippets: 0, ngrams: 0, bytes: 0 };
    }
  }

  /**
   * Record approved text and/or token ids. Refused input never reaches SQLite. A store that is
   * disabled, unavailable or full returns a refusal instead of throwing.
   */
  record(input: LookasideRecordInput): LookasideWriteResult {
    const refusal = this.writeRefusal();
    if (refusal) return { written: false, snippets: 0, ngrams: 0, reason: refusal };
    if (!isLookasideWriteProvenance(input.provenance)) {
      return { written: false, snippets: 0, ngrams: 0, reason: "provenance_refused" };
    }
    const db = this.db;
    if (!db) return { written: false, snippets: 0, ngrams: 0, reason: this.enabledFlag ? "unavailable" : "disabled" };

    let text: string | null = null;
    if (input.text !== undefined) {
      if (typeof input.text !== "string") return { written: false, snippets: 0, ngrams: 0, reason: "empty_input" };
      if (input.text.length > LOOKASIDE_MAX_SNIPPET_CHARS) {
        return { written: false, snippets: 0, ngrams: 0, reason: "text_too_large" };
      }
      if (input.text.trim().length === 0) return { written: false, snippets: 0, ngrams: 0, reason: "empty_input" };
      text = input.text;
    }

    let tokens: number[] = [];
    if (input.tokens !== undefined && input.tokens.length > 0) {
      const normalized = normalizeLookasideTokens(input.tokens);
      if (!normalized) return { written: false, snippets: 0, ngrams: 0, reason: "tokens_invalid" };
      tokens = normalized.slice(-LOOKASIDE_MAX_INGEST_TOKENS);
    }
    if (text === null && tokens.length < LOOKASIDE_MIN_MATCH_TOKENS + 1) {
      return { written: false, snippets: 0, ngrams: 0, reason: "empty_input" };
    }

    const language = normalizeLookasideLanguage(input.language);
    const at = Math.max(0, Math.trunc(input.at ?? this.now()));
    const ingestionKey = input.deduplicate ? `ingested:${sha256HexPure(JSON.stringify([tokens, text, language]))}` : undefined;
    const seeds = deriveLookasideNGrams(tokens, { maximumRows: this.maxNgrams });
    const insertSnippet = db.prepare("INSERT INTO snippets(language, text, uses, last_used) VALUES(?, ?, 0, ?)");
    const insertNGram = db.prepare(`
      INSERT INTO ngrams(hash, tokens, next_tokens, language, uses, last_used)
      VALUES(?, ?, ?, ?, 1, ?)
      ON CONFLICT(hash, tokens, next_tokens, language) DO UPDATE SET
        uses = uses + 1,
        last_used = CASE WHEN excluded.last_used > last_used THEN excluded.last_used ELSE last_used END
    `);
    db.exec("BEGIN IMMEDIATE");
    try {
      if (ingestionKey && readLookasideMeta(db, ingestionKey) !== undefined) {
        db.exec("COMMIT");
        return { written: false, snippets: 0, ngrams: 0 };
      }
      if (text !== null) insertSnippet.run(language, text, at);
      for (const seed of seeds) {
        insertNGram.run(
          lookasideNGramHash(seed.tokens),
          JSON.stringify(seed.tokens),
          JSON.stringify(seed.nextTokens),
          language,
          at,
        );
      }
      if (ingestionKey) db.prepare("INSERT INTO lookaside_meta(key, value) VALUES(?, ?)").run(ingestionKey, "1");
      db.exec("COMMIT");
    } catch {
      try {
        db.exec("ROLLBACK");
      } catch {
        // The transaction already ended; the write is refused either way.
      }
      return { written: false, snippets: 0, ngrams: 0, reason: "write_failed" };
    }
    try {
      enforceLookasideBounds(db, this.path, this);
    } catch {
      // This write already committed. A bounds failure must not fail the request; the next write
      // retries the same trim.
    }
    return { written: text !== null || seeds.length > 0, snippets: text !== null ? 1 : 0, ngrams: seeds.length };
  }

  /** The store's query port; see `LookasideProposalPort`. */
  propose(
    tokens: readonly number[],
    options: { language?: string; maximumTokens?: number; now?: number } = {},
  ): LookasideProposal | null {
    return this.query({ tokens, ...options });
  }

  /**
   * Longest stored suffix match, its continuation and confidence. Read-only by default; never
   * throws. `updateUsage: true` advances the hit for callers that are not the verify path.
   */
  query(input: LookasideQueryInput): LookasideProposal | null {
    const db = this.db;
    if (!this.enabledFlag || !db) return null;
    const tokens = normalizeLookasideTokens(input.tokens);
    if (!tokens) return null;
    const now = Math.max(0, Math.trunc(input.now ?? this.now()));
    const maximumTokens = clampLookasideInteger(
      input.maximumTokens ?? LOOKASIDE_MAX_CONTINUATION_TOKENS,
      1,
      LOOKASIDE_MAX_CONTINUATION_TOKENS,
    );
    const language = input.language === undefined ? undefined : normalizeLookasideLanguage(input.language);
    const statement = db.prepare(
      language === undefined
        ? "SELECT tokens, next_tokens, uses, last_used, language FROM ngrams WHERE hash = ?"
        : "SELECT tokens, next_tokens, uses, last_used, language FROM ngrams WHERE hash = ? AND language = ?",
    );
    try {
      const longest = Math.min(input.exactMatchTokens ?? LOOKASIDE_MAX_MATCH_TOKENS, tokens.length);
      const shortest = input.exactMatchTokens ?? LOOKASIDE_MIN_MATCH_TOKENS;
      for (let length = longest; length >= shortest; length -= 1) {
        const suffix = tokens.slice(-length);
        const hash = lookasideNGramHash(suffix);
        const raw = language === undefined ? statement.all(hash) : statement.all(hash, language);
        const rows = raw.map(parseLookasideRow).filter((row): row is LookasideNGramRow => row !== null);
        if (rows.length === 0) continue;
        const proposal = chooseLookasideProposal(tokens, rows, { now, maximumTokens });
        if (!proposal) continue;
        if (input.updateUsage === true) this.recordAccepted(proposal, now);
        return proposal;
      }
      return null;
    } catch {
      this.fail("corrupt");
      return null;
    }
  }

  /** Clears both tables. The workspace opt-in and schema identity stay; the file is vacuumed. */
  clear(): { cleared: boolean; reason?: LookasideWriteRefusal } {
    if (!this.enabledFlag) return { cleared: false, reason: "disabled" };
    const db = this.db;
    if (!db) return { cleared: false, reason: "unavailable" };
    try {
      db.exec("BEGIN IMMEDIATE");
      db.exec("DELETE FROM ngrams");
      db.exec("DELETE FROM snippets");
      db.exec("DELETE FROM lookaside_meta WHERE key LIKE 'ingested:%'");
      db.exec("DELETE FROM sqlite_sequence");
      db.exec("COMMIT");
      db.exec("VACUUM");
      return { cleared: true };
    } catch {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Nothing left to roll back.
      }
      return { cleared: false, reason: "write_failed" };
    }
  }

  /** Closes the database. Idempotent; safe on a disabled or corrupt store. */
  close(): void {
    if (!this.db) return;
    try {
      this.db.close();
    } catch {
      // Closing a corrupt handle is best effort.
    }
    this.db = null;
    if (this.unavailableReason === null) this.unavailableReason = "closed";
  }

  private writeRefusal(): LookasideWriteRefusal | null {
    if (!this.enabledFlag) return "disabled";
    if (!this.db) return "unavailable";
    return null;
  }

  /**
   * Advance the matched prefix after the verifier accepted at least one proposed token. Rejected
   * proposals never call this, so confidence tracks what actually paid for a verify row.
   */
  recordAccepted(proposal: LookasideProposal, at?: number): void {
    const db = this.db;
    if (!this.enabledFlag || !db) return;
    const prefix = normalizeLookasideTokens(proposal.matchedTokens);
    if (!prefix) return;
    try {
      db.prepare("UPDATE ngrams SET uses = uses + 1, last_used = ? WHERE hash = ? AND tokens = ? AND language = ?").run(
        Math.max(0, Math.trunc(at ?? this.now())),
        lookasideNGramHash(prefix),
        JSON.stringify(prefix),
        proposal.language,
      );
    } catch {
      this.fail("corrupt");
    }
  }

  private fileBytes(): number {
    try {
      return statSync(this.path).size;
    } catch {
      return 0;
    }
  }

  private fail(reason: LookasideUnavailableReason): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // A corrupt handle may already be unusable.
      }
    }
    this.db = null;
    this.unavailableReason = reason;
  }
}

/** Opens (or refuses to open) one workspace's lookaside store. Never throws. */
export async function openLookasideStore(options: OpenLookasideStoreOptions): Promise<LookasideStore> {
  const store = new LookasideStore(options);
  await store.open();
  return store;
}
