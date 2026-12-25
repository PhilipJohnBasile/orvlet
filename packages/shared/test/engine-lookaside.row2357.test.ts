// Run with: pnpm exec tsx --test packages/shared/test/engine-lookaside.row2357.test.ts
// Lookaside draft cache (row 2357, specs/orvlet-engine-hybrid-moe-lookaside.md §2).
// Storage and selection only: no weights, no engine process, no tokenizer.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";

import {
  chooseLookasideProposal,
  deriveLookasideNGrams,
  lookasideConfidence,
  LookasideSpeculativeCandidateSource,
  planSpeculativeCandidates,
  LOOKASIDE_CANDIDATE_SOURCE_ORDER,
  LOOKASIDE_RECENCY_HALF_LIFE_MS,
  type LookasideProposalPort,
  type SpeculativeCandidateSource,
} from "../src/engine-lookaside.ts";
import {
  openLookasideStore,
  LOOKASIDE_DATABASE_FILE,
  LOOKASIDE_DIRECTORY_NAME,
  type LookasideStore,
} from "../src/node/engineLookasideStore.ts";

const CLOCK = 1_700_000_000_000;
const dirs: string[] = [];
const stores: LookasideStore[] = [];

async function workspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-lookaside-row2357-"));
  dirs.push(dir);
  return dir;
}

async function store(
  root: string,
  options: Partial<Parameters<typeof openLookasideStore>[0]> = {},
): Promise<LookasideStore> {
  const opened = await openLookasideStore({
    workspaceRoot: root,
    enabled: true,
    now: () => CLOCK,
    ...options,
  });
  stores.push(opened);
  return opened;
}

function databasePath(root: string): string {
  return join(root, LOOKASIDE_DIRECTORY_NAME, LOOKASIDE_DATABASE_FILE);
}

afterEach(async () => {
  for (const opened of stores.splice(0)) opened.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("lookaside store round trip (row 2357)", () => {
  it("writes to a real SQLite file, reads the longest continuation and survives a restart", async () => {
    const root = await workspace();
    const first = await store(root);
    const written = first.record({
      language: "typescript",
      text: "export function add(a: number, b: number) {\n  return a + b;\n}\n",
      tokens: [101, 102, 103, 104, 105, 106, 107, 108],
      provenance: "user",
      at: CLOCK,
    });
    assert.equal(written.written, true);
    assert.equal(written.snippets, 1);
    assert.ok(written.ngrams > 0);

    const proposal = first.query({ tokens: [101, 102], language: "typescript", now: CLOCK, updateUsage: false });
    assert.ok(proposal);
    assert.deepEqual(proposal.tokens, [103, 104, 105, 106, 107, 108]);
    assert.equal(proposal.matchLength, 2);
    assert.equal(proposal.language, "typescript");
    assert.ok(proposal.confidence > 0 && proposal.confidence <= 1);
    assert.equal(first.query({ tokens: [101, 102], language: "python", now: CLOCK }), null);

    const path = databasePath(root);
    assert.equal(existsSync(path), true);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const status = first.status();
    assert.equal(status.available, true);
    assert.equal(status.snippets, 1);
    assert.ok(status.ngrams > 0);
    assert.equal(status.bytes, statSync(path).size);

    const raw = new DatabaseSync(path, { readOnly: true });
    try {
      const meta = raw.prepare("SELECT key, value FROM lookaside_meta ORDER BY key").all() as Array<{ key: string; value: string }>;
      assert.deepEqual(meta.map((row) => row.key), ["schema_version", "workspace_key"]);
      const snippets = raw.prepare("SELECT language, text, uses, last_used FROM snippets").all() as Array<{
        language: string;
        text: string;
        uses: number;
        last_used: number;
      }>;
      assert.equal(snippets.length, 1);
      assert.equal(snippets[0]?.language, "typescript");
      assert.match(snippets[0]?.text ?? "", /export function add/u);
      assert.equal(snippets[0]?.last_used, CLOCK);
    } finally {
      raw.close();
    }

    first.close();
    const second = await store(root);
    const afterRestart = second.query({ tokens: [101, 102], language: "typescript", now: CLOCK, updateUsage: false });
    assert.deepEqual(afterRestart?.tokens, [103, 104, 105, 106, 107, 108]);
  });

  it("returns the longest stored prefix, not the first hash hit", async () => {
    const root = await workspace();
    const opened = await store(root);
    opened.record({
      language: "python",
      tokens: [1, 2, 3, 4, 5, 6],
      provenance: "assistant",
      at: CLOCK,
    });
    const proposal = opened.query({ tokens: [1, 2, 3], language: "python", now: CLOCK, updateUsage: false });
    assert.ok(proposal);
    assert.equal(proposal.matchLength, 3);
    assert.deepEqual(proposal.tokens, [4, 5, 6]);
  });

  it("advances uses only after the verifier reports an accepted candidate", async () => {
    const root = await workspace();
    const opened = await store(root);
    opened.record({ language: "plain", tokens: [1, 2, 3, 4, 5, 6], provenance: "user", at: CLOCK });
    const first = opened.query({ tokens: [1, 2], now: CLOCK });
    assert.equal(first?.uses, 1);
    const second = opened.query({ tokens: [1, 2], now: CLOCK });
    assert.equal(second?.uses, 1);
    opened.recordAccepted(second as NonNullable<typeof second>, CLOCK + 1);
    const third = opened.query({ tokens: [1, 2], now: CLOCK + 1 });
    assert.equal(third?.uses, 2);
    assert.ok((third?.confidence ?? 0) > (first?.confidence ?? 0));
  });

  it("drives the store through the typed candidate source and advances acceptance", async () => {
    const root = await workspace();
    const opened = await store(root);
    opened.record({ language: "typescript", tokens: [10, 11, 12, 13, 14, 15], provenance: "user", at: CLOCK });
    const source = new LookasideSpeculativeCandidateSource(opened, {
      history: [10, 11],
      language: "typescript",
    });
    assert.deepEqual(source.propose(3), [12, 13, 14]);
    source.record(3, 2, [12, 13]);
    assert.equal(source.proposedCount, 3);
    assert.equal(source.acceptedCount, 2);
    const after = opened.query({ tokens: [10, 11], language: "typescript", now: CLOCK });
    assert.equal(after?.uses, 2);
  });

  it("caps the continuation at 16 tokens and honours a smaller limit", async () => {
    const root = await workspace();
    const opened = await store(root);
    const tokens = Array.from({ length: 40 }, (_, index) => index + 1);
    opened.record({ language: "plain", tokens, provenance: "user", at: CLOCK });
    const capped = opened.query({ tokens: [1, 2], maximumTokens: 5, now: CLOCK, updateUsage: false });
    assert.deepEqual(capped?.tokens, [3, 4, 5, 6, 7]);
    const whole = opened.query({ tokens: [1, 2], now: CLOCK, updateUsage: false });
    assert.equal(whole?.tokens.length, 16);
  });
});

describe("lookaside opt-in and provenance", () => {
  it("creates no directory, file or row when the workspace has not opted in", async () => {
    const root = await workspace();
    const opened = await openLookasideStore({ workspaceRoot: root, enabled: false, now: () => CLOCK });
    stores.push(opened);
    const write = opened.record({ language: "plain", text: "approved text", tokens: [1, 2, 3], provenance: "user" });
    assert.equal(write.written, false);
    assert.equal(write.reason, "disabled");
    assert.equal(opened.query({ tokens: [1, 2] }), null);
    assert.equal(existsSync(join(root, LOOKASIDE_DIRECTORY_NAME)), false);
    assert.equal(existsSync(databasePath(root)), false);
    assert.equal(opened.status().available, false);
    assert.equal(opened.status().reason, "disabled");
    assert.equal(opened.status().maxBytes, 64 * 1024 * 1024);
    assert.equal(opened.status().maxNgrams, 50_000);
    assert.equal(opened.status().maxSnippets, 5_000);
  });

  it("refuses network, hidden-model and credential provenance before SQLite sees it", async () => {
    const root = await workspace();
    const opened = await store(root);
    for (const provenance of ["network", "hidden-model-state", "credential", "unknown", ""]) {
      const result = opened.record({
        language: "plain",
        text: "must not be stored",
        tokens: [9, 9, 9, 9],
        provenance,
        at: CLOCK,
      });
      assert.equal(result.written, false);
      assert.equal(result.reason, "provenance_refused");
    }
    opened.record({ language: "plain", text: "too many tokens", tokens: [-1, 2, 3], provenance: "user" });
    assert.deepEqual(opened.status().snippets, 0);
    assert.deepEqual(opened.status().ngrams, 0);
    assert.equal(opened.query({ tokens: [9, 9] }), null);
  });

  it("refuses an oversized snippet and an invalid token stream without a partial write", async () => {
    const root = await workspace();
    const opened = await store(root);
    const oversized = opened.record({
      language: "plain",
      text: "x".repeat(64 * 1024 + 1),
      provenance: "user",
      at: CLOCK,
    });
    assert.equal(oversized.written, false);
    assert.equal(oversized.reason, "text_too_large");
    const invalid = opened.record({ language: "plain", tokens: [1, 2, Number.NaN], provenance: "user", at: CLOCK });
    assert.equal(invalid.reason, "tokens_invalid");
    assert.equal(opened.status().snippets + opened.status().ngrams, 0);
  });
});

describe("lookaside bounds and eviction", () => {
  it("keeps n-grams and snippets under their row caps and evicts the oldest", async () => {
    const root = await workspace();
    const opened = await store(root, { maxNgrams: 12, maxSnippets: 2, maxBytes: 256 * 1024 });
    for (let index = 0; index < 5; index += 1) {
      const base = (index + 1) * 10;
      opened.record({
        language: "plain",
        text: `snippet ${index}`,
        tokens: [base + 1, base + 2, base + 3, base + 4, base + 5, base + 6],
        provenance: "user",
        at: CLOCK + index,
      });
    }
    const status = opened.status();
    assert.ok(status.ngrams <= 12, `ngrams ${status.ngrams} exceeds 12`);
    assert.ok(status.snippets <= 2, `snippets ${status.snippets} exceeds 2`);
    const latest = opened.query({ tokens: [51, 52], now: CLOCK, updateUsage: false });
    assert.deepEqual(latest?.tokens, [53, 54, 55, 56]);
    const oldest = opened.query({ tokens: [11, 12], now: CLOCK, updateUsage: false });
    assert.equal(oldest, null);
  });

  it("vacuums the file under the byte cap when large snippets exceed it", async () => {
    const root = await workspace();
    const opened = await store(root, { maxBytes: 64 * 1024, maxSnippets: 10, maxNgrams: 100 });
    for (let index = 0; index < 3; index += 1) {
      const result = opened.record({
        language: "plain",
        text: `${index}`.padEnd(56 * 1024, "x"),
        provenance: "user",
        at: CLOCK + index,
      });
      assert.equal(result.written, true);
      assert.ok(opened.status().bytes <= 64 * 1024, `bytes ${opened.status().bytes} exceeds the cap`);
    }
  });
});

describe("lookaside workspace isolation and lifecycle", () => {
  it("keeps two workspaces separate even for the same token prefix", async () => {
    const rootA = await workspace();
    const rootB = await workspace();
    const a = await store(rootA);
    const b = await store(rootB);
    a.record({ language: "plain", tokens: [1, 2, 3, 4], provenance: "user", at: CLOCK });
    b.record({ language: "plain", tokens: [1, 2, 9, 9], provenance: "user", at: CLOCK });
    assert.deepEqual(a.query({ tokens: [1, 2], now: CLOCK, updateUsage: false })?.tokens, [3, 4]);
    assert.deepEqual(b.query({ tokens: [1, 2], now: CLOCK, updateUsage: false })?.tokens, [9, 9]);
  });

  it("treats a database copied into another workspace as absent and never overwrites it", async () => {
    const rootA = await workspace();
    const rootB = await workspace();
    const a = await store(rootA);
    a.record({ language: "plain", text: "workspace A", tokens: [1, 2, 3, 4], provenance: "user", at: CLOCK });
    a.close();
    mkdirSync(join(rootB, LOOKASIDE_DIRECTORY_NAME), { recursive: true });
    await copyFile(databasePath(rootA), databasePath(rootB));

    const b = await store(rootB);
    const status = b.status();
    assert.equal(status.available, false);
    assert.equal(status.reason, "workspace_mismatch");
    assert.equal(b.query({ tokens: [1, 2] }), null);
    const write = b.record({ language: "plain", tokens: [5, 6, 7, 8], provenance: "user", at: CLOCK });
    assert.equal(write.written, false);
    assert.equal(write.reason, "unavailable");
    assert.equal(b.status().snippets, 0);
  });

  it("clears both tables and stays clear after a restart", async () => {
    const root = await workspace();
    const opened = await store(root);
    opened.record({ language: "plain", text: "clear me", tokens: [1, 2, 3, 4], provenance: "user", at: CLOCK });
    assert.ok(opened.status().snippets > 0 && opened.status().ngrams > 0);
    assert.deepEqual(opened.clear(), { cleared: true });
    assert.equal(opened.status().snippets, 0);
    assert.equal(opened.status().ngrams, 0);
    assert.equal(opened.query({ tokens: [1, 2] }), null);
    assert.equal(existsSync(databasePath(root)), true);

    opened.close();
    const reopened = await store(root);
    assert.equal(reopened.status().snippets, 0);
    assert.equal(reopened.query({ tokens: [1, 2] }), null);
  });

  it("survives a corrupt database as an absent store", async () => {
    const root = await workspace();
    mkdirSync(join(root, LOOKASIDE_DIRECTORY_NAME), { recursive: true });
    await writeFile(databasePath(root), "this is not a sqlite database", "utf8");
    const opened = await store(root);
    assert.equal(opened.status().available, false);
    assert.equal(opened.status().reason, "corrupt");
    assert.equal(opened.query({ tokens: [1, 2] }), null);
    const write = opened.record({ language: "plain", tokens: [1, 2, 3], provenance: "user", at: CLOCK });
    assert.equal(write.written, false);
    assert.equal(write.reason, "unavailable");
    assert.deepEqual(opened.clear(), { cleared: false, reason: "unavailable" });
    opened.close();

    const again = await store(root);
    assert.equal(again.status().reason, "corrupt");
    assert.equal(again.query({ tokens: [1, 2] }), null);
  });
});

describe("lookaside deterministic selection", () => {
  it("returns identical proposals for identical databases and a fixed clock", async () => {
    const rootA = await workspace();
    const rootB = await workspace();
    const a = await store(rootA);
    const b = await store(rootB);
    for (const opened of [a, b]) {
      opened.record({
        language: "typescript",
        text: "const value = compute(input);",
        tokens: [10, 11, 12, 13, 14, 15, 16, 17, 18],
        provenance: "user",
        at: CLOCK,
      });
    }
    const first = a.query({ tokens: [10, 11, 12], language: "typescript", now: CLOCK, updateUsage: false });
    const second = b.query({ tokens: [10, 11, 12], language: "typescript", now: CLOCK, updateUsage: false });
    assert.deepEqual(first, second);
    for (let index = 0; index < 5; index += 1) {
      assert.deepEqual(
        a.query({ tokens: [10, 11, 12], language: "typescript", now: CLOCK, updateUsage: false }),
        first,
      );
    }
  });

  it("scores usage and recency deterministically", () => {
    assert.equal(lookasideConfidence({ uses: 1, lastUsed: CLOCK, now: CLOCK }), 0.5);
    assert.equal(lookasideConfidence({ uses: 2, lastUsed: CLOCK, now: CLOCK }), 0.75);
    assert.equal(
      lookasideConfidence({ uses: 1, lastUsed: CLOCK - LOOKASIDE_RECENCY_HALF_LIFE_MS, now: CLOCK }),
      0.375,
    );
    assert.equal(lookasideConfidence({ uses: 0, lastUsed: CLOCK, now: CLOCK }), 0);
    assert.equal(
      lookasideConfidence({ uses: 1, lastUsed: CLOCK + 60_000, now: CLOCK }),
      lookasideConfidence({ uses: 1, lastUsed: CLOCK, now: CLOCK }),
    );
  });

  it("picks the longest match, then confidence, then a canonical tie-break", () => {
    const rows = [
      { tokens: [1, 2], nextTokens: [3, 4], uses: 1, lastUsed: CLOCK, language: "plain" },
      { tokens: [1, 2, 3], nextTokens: [4, 5], uses: 1, lastUsed: CLOCK, language: "plain" },
      { tokens: [1, 2, 3], nextTokens: [4, 6], uses: 9, lastUsed: CLOCK, language: "plain" },
    ];
    const proposal = chooseLookasideProposal([1, 2, 3], rows, { now: CLOCK, maximumTokens: 8 });
    assert.ok(proposal);
    assert.equal(proposal.matchLength, 3);
    assert.deepEqual(proposal.tokens, [4, 6]);
    assert.ok(proposal.confidence > 0.5);

    const capped = chooseLookasideProposal([1, 2, 3], rows, { now: CLOCK, maximumTokens: 1 });
    assert.deepEqual(capped?.tokens, [4]);
  });

  it("derives bounded n-grams and collapses duplicates within one call", () => {
    const seeds = deriveLookasideNGrams([1, 2, 3, 4, 5]);
    assert.ok(seeds.length > 0);
    assert.deepEqual(
      seeds.find((seed) => seed.tokens.length === 2 && seed.tokens[0] === 1 && seed.tokens[1] === 2)?.nextTokens,
      [3, 4, 5],
    );
    const repeated = deriveLookasideNGrams([1, 2, 3, 1, 2, 3]);
    const keys = repeated.map((seed) => `${seed.tokens.join(",")}|${seed.nextTokens.join(",")}`);
    assert.equal(new Set(keys).size, keys.length);
  });
});

describe("lookaside candidate-source contract", () => {
  const proposalPort = (enabled: boolean, available?: boolean): LookasideProposalPort => ({
    enabled,
    available,
    propose(tokens, options) {
      assert.ok(tokens.length > 0);
      return {
        tokens: [900, 901, 902].slice(0, options.maximumTokens ?? 16),
        matchedTokens: [1, 2],
        confidence: 0.5,
        matchLength: 2,
        uses: 1,
        lastUsed: CLOCK,
        language: options.language ?? "plain",
      };
    },
  });

  it("matches the engine shape and defers the acceptance floor to the engine", () => {
    const source = new LookasideSpeculativeCandidateSource(proposalPort(true), { history: [1, 2, 3, 4] });
    assert.equal(source.identifier, "lookaside");
    assert.equal(source.proposedCount, 0);
    assert.equal(source.acceptedCount, 0);
    assert.equal(source.isActive, true);
    assert.deepEqual(source.propose(2), [900, 901]);
    assert.equal(source.proposedCount, 0);
    source.record(2, 1, [900, 7]);
    assert.equal(source.proposedCount, 2);
    assert.equal(source.acceptedCount, 1);
    assert.equal(source.isActive, true);
    // Even a source that never lands stays active for the engine to retire.
    source.record(100, 0, []);
    assert.equal(source.isActive, true);

    const disabled = new LookasideSpeculativeCandidateSource(proposalPort(false), { history: [1, 2, 3] });
    assert.equal(disabled.isActive, false);
    assert.deepEqual(disabled.propose(4), []);

    const absent = new LookasideSpeculativeCandidateSource(proposalPort(true, false), { history: [1, 2, 3] });
    assert.equal(absent.isActive, false);
    assert.deepEqual(absent.propose(4), []);

    let acceptedCalls = 0;
    const port = proposalPort(true);
    port.recordAccepted = () => {
      acceptedCalls += 1;
    };
    const counted = new LookasideSpeculativeCandidateSource(port, { history: [1, 2, 3, 4] });
    counted.propose(2);
    counted.record(2, 0, [900, 901]);
    assert.equal(acceptedCalls, 0);
    counted.propose(2);
    counted.record(2, 1, [900, 7]);
    assert.equal(acceptedCalls, 1);
  });

  it("plans prompt lookup, lookaside and MTP in order under one draft budget", () => {
    assert.deepEqual(LOOKASIDE_CANDIDATE_SOURCE_ORDER, ["promptLookup", "lookaside", "mtp"]);
    const make = (identifier: string, tokens: number[], active = true): SpeculativeCandidateSource => ({
      identifier,
      proposedCount: 0,
      acceptedCount: 0,
      isActive: active,
      propose: (limit) => tokens.slice(0, limit),
      record: () => undefined,
    });
    const plan = planSpeculativeCandidates(
      [make("mtp", [6, 7]), make("lookaside", [4, 5]), make("promptLookup", [1, 2, 3])],
      4,
    );
    assert.deepEqual(plan, [
      { source: "promptLookup", tokens: [1, 2, 3] },
      { source: "lookaside", tokens: [4] },
    ]);
    const lookasideOff = planSpeculativeCandidates(
      [make("promptLookup", [], true), make("lookaside", [4, 5], false), make("mtp", [6, 7])],
      3,
    );
    assert.deepEqual(lookasideOff, [{ source: "mtp", tokens: [6, 7] }]);
  });
});

describe("lookaside file permissions", () => {
  it("sets the database to 0600 even when the file was made world-readable", async () => {
    const root = await workspace();
    const first = await store(root);
    first.record({ language: "plain", tokens: [1, 2, 3, 4], provenance: "user", at: CLOCK });
    first.close();
    const path = databasePath(root);
    chmodSync(path, 0o644);
    const reopened = await store(root);
    assert.equal(reopened.status().available, true);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  });
});

it("approved-corpus ingestion is idempotent inside a tokenizer/consent partition", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-lookaside-idempotent-"));
  const store = await openLookasideStore({ workspaceRoot: root, enabled: true, tokenizerRevision: "A", partitionKey: "A:epoch-1" });
  try {
    const input = { tokens: [1, 2, 3, 4, 5], provenance: "approved-workspace-file", deduplicate: true };
    assert.equal(store.record(input).written, true);
    const before = store.query({ tokens: [1, 2, 3], exactMatchTokens: 3 });
    const ngrams = store.status().ngrams;
    assert.equal(store.record(input).written, false);
    assert.equal(store.status().ngrams, ngrams);
    assert.equal(store.query({ tokens: [1, 2, 3], exactMatchTokens: 3 })?.uses, before?.uses);
    store.clear(); assert.equal(store.record(input).written, true);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});
