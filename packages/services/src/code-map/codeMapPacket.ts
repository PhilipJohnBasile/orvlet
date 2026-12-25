// Task context packets (specs/code-map.md, "Task context packets"): a compact, revision-bound
// envelope of the symbols, relationships, tests, diagnostics and excerpts a task needs, with the
// freshness the packet observed itself, what it could not cover, and a budget that bounds the whole
// serialized text. Reads the built index and, for verification and excerpts, the project files the
// packet names; never writes anything.
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import {
  CODE_MAP_PACKET_DEFAULT_TOKENS,
  CODE_MAP_PACKET_FORMAT,
  CODE_MAP_PACKET_MAX_FILES,
  type CodeMapPacketFreshness,
  type CodeMapPacketSummary,
  type CodeMapQuery,
  type CodeMapQueryResult,
} from "@orvlet/shared";
import { buildCodeGraph, matchFocusFiles, pageRank, personalizationFor, rankDefinitions } from "./codeMapGraph.js";
import type { StoredCodeMapIndex, StoredCodeRevision } from "./codeMapModel.js";
import {
  enforceEnvelopeBudget,
  excerptText,
  MAX_OMITTED_ENTRIES,
  lineRange,
  symbolId,
  type Envelope,
  type PacketAnchor,
  type PacketDiagnostic,
  type PacketExcerpt,
  type PacketFileState,
  type PacketOmitted,
  type PacketRelation,
  type PacketSymbol,
  type PacketTest,
  type PacketTraceFrame,
} from "./codeMapPacketEnvelope.js";
import { resolvePacketTrace } from "./codeMapPacketTrace.js";
import { CodeMapRequestError, errorMessage, readProjectFile, type CachedIndex } from "./codeMapProjectFile.js";
import { collectSymbolRelations, findSymbols, innermostDefinition } from "./codeMapNavigation.js";

export { type Envelope, type PacketFileState } from "./codeMapPacketEnvelope.js";

/** A stat-only freshness walk is bounded tighter than Settings → Check freshness: a packet is one tool call. */
export const CODE_MAP_PACKET_FRESHNESS_TIME_MS = 10_000;
const MAX_FOCUS_FILE_MATCHES = 5;
const MAX_SYMBOL_MATCHES = 5;
const MAX_DEFINITIONS_PER_FOCUS_FILE = 10;
const MAX_RELATIONS_PER_ANCHOR = 8;
const MAX_IMPORT_RELATIONS_PER_FILE = 8;
const MAX_TESTS = 10;
const MAX_RELATED_SYMBOLS = 30;
const TEST_PATH = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:test_[^/]*|[^/]*_test|conftest)\.py$/u;
/** Every unresolved item carries this: a zero-hit lookup is never proof that the project lacks it. */
const NOT_PROOF_OF_ABSENCE =
  "zero hits are never proof of absence: the map can be stale or incomplete and cannot see a rewrite that keeps size and mtime; refresh the code map or read the files directly";

export interface CodeMapPacketDeps {
  /** Stat-only comparison of the project with the index; throws when it cannot finish in time. */
  freshness?: (root: string, index: StoredCodeMapIndex, signal: AbortSignal) => Promise<{ added: number; changed: number; removed: number }>;
  /** The source revision now; never throws. */
  revision?: (root: string) => Promise<StoredCodeRevision>;
  now: () => number;
}

type Anchor = PacketAnchor;

/**
 * Builds the packet for `query` (action "packet"). The returned text is the serialized envelope and
 * is never longer than the budget; what did not fit or could not be verified is reported inside it.
 */
export async function buildCodeContextPacket(
  entry: CachedIndex,
  query: CodeMapQuery,
  deps: CodeMapPacketDeps,
  note?: string,
  signal?: AbortSignal,
): Promise<CodeMapQueryResult> {
  const index = entry.index;
  const files = index.files;
  const budget = query.budgetTokens ?? CODE_MAP_PACKET_DEFAULT_TOKENS;
  const task = query.task ?? query.query;
  if (!task && !query.stackTrace && !(query.diagnostics?.length ?? 0) && !(query.focusFiles?.length ?? 0) && !(query.focusSymbols?.length ?? 0)) {
    throw new CodeMapRequestError("Give the task in `task` (and the files, symbols, diagnostics or stack trace it is about).");
  }
  const omitted: PacketOmitted[] = [];
  let omittedCount = 0;
  const omit = (item: string, reason: string): void => {
    omittedCount += 1;
    if (omitted.length < MAX_OMITTED_ENTRIES) omitted.push({ item, reason });
  };
  const indexedAt = new Date(index.indexedAt).toISOString();

  // ---- Anchors: diagnostics, focus symbols, focus files ----
  const anchors: Anchor[] = [];
  const anchorKeys = new Set<string>();
  const addAnchor = (anchor: Anchor): void => {
    const key = `${anchor.file}:${anchor.definition}`;
    if (anchorKeys.has(key)) return;
    anchorKeys.add(key);
    anchors.push(anchor);
  };
  const skippedByPath = new Map(index.skipped.map((item) => [item.path, item.reason]));
  const skippedReason = (wanted: string): string | undefined => {
    const normalized = wanted.replace(/^\.\//u, "");
    for (const [path, reason] of skippedByPath) if (path === normalized || path.endsWith(`/${normalized}`)) return reason;
    return undefined;
  };

  // ---- Stack trace: the workspace frames it names come first, in stack order ----
  const { trace, frames: traceFrames, files: traceFiles } = query.stackTrace
    ? resolvePacketTrace({ stackTrace: query.stackTrace, files, root: index.root, indexedAt, notProof: NOT_PROOF_OF_ABSENCE, omit, skippedReason, addAnchor })
    : { trace: undefined, frames: [] as PacketTraceFrame[], files: [] as number[] };

  const diagnostics: PacketDiagnostic[] = [];
  let anchoredDiagnostics = 0;
  for (const diagnostic of query.diagnostics ?? []) {
    const matches = matchFocusFiles(files, [diagnostic.path], index.root);
    if (matches.length === 0) {
      const reason = skippedReason(diagnostic.path);
      diagnostics.push({ path: diagnostic.path, ...(diagnostic.line !== undefined ? { line: diagnostic.line } : {}), message: diagnostic.message, scope: null, state: "not-indexed" });
      omit(
        `diagnostic ${diagnostic.path}`,
        reason ? `skipped at indexing: ${reason}; read the file directly` : `not in the code map (as of ${indexedAt}); ${NOT_PROOF_OF_ABSENCE}`,
      );
      continue;
    }
    const fileIndex = matches[0]!;
    const file = files[fileIndex]!;
    const scope = diagnostic.line !== undefined ? innermostDefinition(file, diagnostic.line) : undefined;
    if (scope !== undefined) addAnchor({ file: fileIndex, definition: scope, role: "diagnostic" });
    anchoredDiagnostics += 1;
    diagnostics.push({
      path: file.path,
      ...(diagnostic.line !== undefined ? { line: diagnostic.line } : {}),
      message: diagnostic.message,
      scope: scope !== undefined ? symbolId(files, fileIndex, scope) : null,
      state: "unverified",
    });
    if (scope === undefined && diagnostic.line === undefined) {
      file.definitions.forEach((definition, position) => {
        if (definition.parent === undefined && position < MAX_DEFINITIONS_PER_FOCUS_FILE) addAnchor({ file: fileIndex, definition: position, role: "diagnostic" });
      });
    }
  }

  const focus = { focusFiles: query.focusFiles ?? [], focusSymbols: query.focusSymbols ?? [] };
  const graph = buildCodeGraph(files, focus);
  const ranked = rankDefinitions(graph, pageRank(graph, personalizationFor(graph, focus, index.root)));
  const rankOf = new Map(ranked.map((item) => [`${item.file}:${item.definition}`, item.rank]));
  const rank = (file: number, definition: number): number => rankOf.get(`${file}:${definition}`) ?? 0;

  let resolvedSymbols = 0;
  for (const wanted of focus.focusSymbols) {
    const matches = findSymbols(files, wanted, MAX_SYMBOL_MATCHES, rank).filter((match) => match.score >= 500);
    if (matches.length === 0) {
      omit(`symbol ${wanted}`, `no definition matches in the code map (as of ${indexedAt}); ${NOT_PROOF_OF_ABSENCE}`);
      continue;
    }
    resolvedSymbols += 1;
    const best = matches[0]!.score;
    for (const match of matches) if (match.score === best || match.score >= 900) addAnchor({ file: match.file, definition: match.definition, role: "focus" });
  }

  let resolvedFiles = 0;
  for (const wanted of focus.focusFiles) {
    const matches = matchFocusFiles(files, [wanted], index.root);
    if (matches.length === 0) {
      const reason = skippedReason(wanted);
      omit(
        `file ${wanted}`,
        reason
          ? `skipped at indexing: ${reason}`
          : `not in the code map (as of ${indexedAt}); only TypeScript, JavaScript, Python, Rust and Java files are indexed. ${NOT_PROOF_OF_ABSENCE}`,
      );
      continue;
    }
    resolvedFiles += 1;
    for (const fileIndex of matches.slice(0, MAX_FOCUS_FILE_MATCHES)) {
      const file = files[fileIndex]!;
      const topLevel = file.definitions
        .map((definition, position) => ({ definition, position }))
        .filter((item) => item.definition.parent === undefined)
        .sort((left, right) => rank(fileIndex, right.position) - rank(fileIndex, left.position) || left.position - right.position)
        .slice(0, MAX_DEFINITIONS_PER_FOCUS_FILE);
      for (const item of topLevel) addAnchor({ file: fileIndex, definition: item.position, role: "focus-file" });
    }
  }

  // ---- Relationships and related symbols ----
  const relations: PacketRelation[] = [];
  const related: Anchor[] = [];
  const relatedKeys = new Set<string>();
  const addRelated = (file: number, definition: number): void => {
    if (definition < 0) return;
    const key = `${file}:${definition}`;
    if (anchorKeys.has(key) || relatedKeys.has(key)) return;
    relatedKeys.add(key);
    related.push({ file, definition, role: "related" });
  };
  for (const anchor of anchors) {
    for (const relation of collectSymbolRelations(graph, anchor.file, anchor.definition, MAX_RELATIONS_PER_ANCHOR)) {
      const self = symbolId(files, anchor.file, anchor.definition);
      const other = symbolId(files, relation.file, relation.definition);
      relations.push(relation.kind === "calls" ? { from: self, kind: "calls", to: other } : { from: other, kind: "calledBy", to: self });
      addRelated(relation.file, relation.definition);
    }
  }
  const anchorFiles = [...new Set(anchors.map((anchor) => anchor.file))];
  for (const fileIndex of anchorFiles) {
    const file = files[fileIndex]!;
    let count = 0;
    for (const item of file.imports) {
      if (!item.resolved || count >= MAX_IMPORT_RELATIONS_PER_FILE) continue;
      relations.push({ from: file.path, kind: "imports", to: item.resolved });
      count += 1;
    }
    count = 0;
    files.forEach((other) => {
      if (count >= MAX_IMPORT_RELATIONS_PER_FILE || other === file || !other.imports.some((item) => item.resolved === file.path)) return;
      relations.push({ from: other.path, kind: "importedBy", to: file.path });
      count += 1;
    });
  }
  related.sort((left, right) => rank(right.file, right.definition) - rank(left.file, left.definition));
  const relatedKept = related.slice(0, MAX_RELATED_SYMBOLS);
  for (const dropped of related.slice(MAX_RELATED_SYMBOLS)) omit(symbolId(files, dropped.file, dropped.definition), "related symbol beyond the packet's limit");

  // ---- Tests referring to the anchors ----
  const anchorNames = new Set(anchors.map((anchor) => files[anchor.file]!.definitions[anchor.definition]!.name));
  const anchorPaths = new Set(anchorFiles.map((fileIndex) => files[fileIndex]!.path));
  const tests: PacketTest[] = [];
  const testCandidates = files
    .map((file, fileIndex) => {
      if (!TEST_PATH.test(file.path) || anchorPaths.has(file.path)) return undefined;
      const refers = [...anchorNames].filter((name) => (file.references[name] ?? 0) + (file.references[`.${name}`] ?? 0) > 0);
      const importsAnchor = file.imports.some((item) => item.resolved && anchorPaths.has(item.resolved));
      if (refers.length === 0 && !importsAnchor) return undefined;
      const weight = refers.reduce((sum, name) => sum + (file.references[name] ?? 0) + (file.references[`.${name}`] ?? 0), 0) + (importsAnchor ? 1 : 0);
      return { fileIndex, refers, weight };
    })
    .filter((item): item is { fileIndex: number; refers: string[]; weight: number } => item !== undefined)
    .sort((left, right) => right.weight - left.weight || left.fileIndex - right.fileIndex);
  for (const candidate of testCandidates.slice(0, MAX_TESTS)) tests.push({ path: files[candidate.fileIndex]!.path, state: "unverified", refers: candidate.refers });
  for (const dropped of testCandidates.slice(MAX_TESTS)) omit(files[dropped.fileIndex]!.path, "test beyond the packet's limit");

  // ---- Verify the files the packet names: stat and content hash, in priority order ----
  const fileOrder: number[] = [];
  const seenFiles = new Set<number>();
  const wantFile = (fileIndex: number): void => {
    if (fileIndex < 0 || seenFiles.has(fileIndex)) return;
    seenFiles.add(fileIndex);
    fileOrder.push(fileIndex);
  };
  for (const fileIndex of traceFiles) wantFile(fileIndex);
  for (const anchor of anchors) wantFile(anchor.file);
  for (const test of tests) wantFile(files.findIndex((file) => file.path === test.path));
  for (const item of relatedKept) wantFile(item.file);
  const states = new Map<number, PacketFileState>();
  const unreadableReason = new Map<number, string>();
  const texts = new Map<number, string>();
  for (const fileIndex of fileOrder) {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("The packet was cancelled.");
    if (states.size >= CODE_MAP_PACKET_MAX_FILES) {
      states.set(fileIndex, "unverified");
      continue;
    }
    const file = files[fileIndex]!;
    const info = await lstat(join(index.root, file.path)).catch(() => undefined);
    if (!info) {
      states.set(fileIndex, "missing");
      continue;
    }
    try {
      const text = await readProjectFile(index.root, file.path);
      const hash = createHash("sha256").update(text, "utf8").digest("hex");
      if (hash === file.sha256) {
        states.set(fileIndex, "verified");
        texts.set(fileIndex, text);
      } else {
        states.set(fileIndex, "stale");
      }
    } catch (error) {
      const message = errorMessage(error);
      states.set(fileIndex, message.endsWith("no longer exists.") ? "missing" : "unreadable");
      unreadableReason.set(fileIndex, message);
    }
  }
  const stateOf = (fileIndex: number): PacketFileState => states.get(fileIndex) ?? "unverified";
  const pathsIn = (state: PacketFileState): string[] => fileOrder.filter((fileIndex) => stateOf(fileIndex) === state).map((fileIndex) => files[fileIndex]!.path);
  for (const fileIndex of fileOrder) {
    const state = stateOf(fileIndex);
    const path = files[fileIndex]!.path;
    if (state === "stale") omit(path, "content differs from the indexed version (size and mtime may be unchanged); its symbols are listed unverified and no excerpt is taken. Refresh the code map.");
    else if (state === "missing") omit(path, "no longer exists (deleted or renamed since indexing); its symbols may have moved");
    else if (state === "unreadable") omit(path, unreadableReason.get(fileIndex) ?? "not readable");
    else if (state === "unverified") omit(path, `not verified: more than ${CODE_MAP_PACKET_MAX_FILES} files in this packet`);
  }

  // ---- Symbols, diagnostics states and excerpts (verified files only) ----
  const symbols: PacketSymbol[] = [...anchors, ...relatedKept].map((anchor) => {
    const file = files[anchor.file]!;
    const definition = file.definitions[anchor.definition]!;
    return {
      id: symbolId(files, anchor.file, anchor.definition),
      kind: definition.kind,
      lines: lineRange(definition),
      signature: definition.signature,
      role: anchor.role,
      state: stateOf(anchor.file),
    };
  });
  for (const diagnostic of diagnostics) {
    if (diagnostic.state === "not-indexed") continue;
    const fileIndex = files.findIndex((file) => file.path === diagnostic.path);
    diagnostic.state = fileIndex >= 0 ? stateOf(fileIndex) : "not-indexed";
  }
  for (const test of tests) test.state = stateOf(files.findIndex((file) => file.path === test.path));
  for (const frame of traceFrames) {
    if (frame.match !== "matched") continue;
    const fileIndex = files.findIndex((file) => file.path === frame.path);
    if (fileIndex >= 0) frame.state = stateOf(fileIndex);
  }
  const excerpts: PacketExcerpt[] = [];
  for (const anchor of [...anchors, ...relatedKept]) {
    const text = texts.get(anchor.file);
    if (text === undefined) continue;
    const definition = files[anchor.file]!.definitions[anchor.definition]!;
    const cut = excerptText(text, definition.line, definition.endLine);
    excerpts.push({ symbol: symbolId(files, anchor.file, anchor.definition), lines: cut.lines, text: cut.text });
  }

  // ---- Freshness and revision ----
  const observedAt = deps.now();
  let freshness: Envelope["freshness"];
  try {
    if (!deps.freshness) throw new Error("No freshness check is available.");
    const counts = await deps.freshness(index.root, index, signal ?? AbortSignal.timeout(CODE_MAP_PACKET_FRESHNESS_TIME_MS));
    const anyStale = fileOrder.some((fileIndex) => stateOf(fileIndex) === "stale" || stateOf(fileIndex) === "missing");
    const status: CodeMapPacketFreshness = counts.added + counts.changed + counts.removed > 0 || anyStale ? "stale" : "fresh";
    freshness = {
      status,
      observedAt,
      method: "stat walk of the project against the index (it cannot see a rewrite that keeps size and mtime); sha256 of every file this packet names",
      ...counts,
      ...(status === "stale"
        ? { note: "The index differs from the project; refresh the code map or read changed files directly. Zero hits are not proof." }
        : {}),
    };
  } catch (error) {
    freshness = {
      status: "unavailable",
      observedAt,
      method: "sha256 of every file this packet names; the stat walk did not finish",
      note: `Freshness could not be observed (${errorMessage(error)}); treat the index as possibly out of date and refresh it before trusting a zero-hit answer.`,
    };
  }
  const observedRevision = deps.revision ? await deps.revision(index.root) : null;
  const indexedRevision = index.revision ?? null;
  const same = indexedRevision?.git && observedRevision?.git ? indexedRevision.git === observedRevision.git : null;

  const envelope: Envelope = {
    packet: CODE_MAP_PACKET_FORMAT,
    task: task ?? "(not given)",
    workspace: { key: index.workspaceKey, root: index.root },
    revision: { indexed: indexedRevision, observed: observedRevision, same },
    index: {
      indexedAt: index.indexedAt,
      extractorVersion: index.extractorVersion,
      files: files.length,
      skippedFiles: index.skipped.length,
      limitReached: index.limitReached === true,
    },
    freshness,
    budget: { tokens: budget, used: 0, estimator: "characters / 3" },
    ...(trace ? { trace } : {}),
    coverage: {
      focusFiles: { requested: focus.focusFiles.length, resolved: resolvedFiles },
      focusSymbols: { requested: focus.focusSymbols.length, resolved: resolvedSymbols },
      diagnostics: { requested: query.diagnostics?.length ?? 0, anchored: anchoredDiagnostics },
      files: {
        verified: pathsIn("verified").length,
        stale: pathsIn("stale").length,
        missing: pathsIn("missing").length,
        unreadable: pathsIn("unreadable").length,
        unverified: pathsIn("unverified").length,
      },
      stale: pathsIn("stale"),
      missing: pathsIn("missing"),
      unreadable: pathsIn("unreadable"),
      unverified: pathsIn("unverified"),
      omitted: omittedCount,
    },
    omitted,
    symbols,
    relationships: relations,
    tests,
    diagnostics,
    excerpts,
    fallback: {
      when: "freshness is not fresh, revision.same is false, or coverage lists omitted, stale, missing or unverified items — and always for an unresolved item, because zero hits are never proof of absence",
      use: "CodeMap search, slice or dependencies for the named items, or read the file; refresh the code map in Settings",
    },
  };

  // ---- Enforce the budget on the entire serialized envelope ----
  const { text, tokens } = enforceEnvelopeBudget(envelope, budget);

  const staleFiles = pathsIn("stale");
  const summary: CodeMapPacketSummary = {
    tokens,
    budgetTokens: budget,
    freshness: freshness.status,
    ...(observedRevision?.git ? { revision: observedRevision.git } : {}),
    omitted: envelope.coverage.omitted,
    ...(staleFiles.length > 0 ? { staleFiles } : {}),
  };
  return {
    action: "packet",
    text,
    indexedFiles: files.length,
    ...(note ? { note } : {}),
    packet: summary,
  };
}
