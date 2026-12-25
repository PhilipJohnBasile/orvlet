// MemoryRecall and MemoryReflect (specs/agent-memory.md, "Tools"). Both read the project's memory
// folder through the file store and the shared memory view, so hidden, deleted and replaced memories
// never appear and dated or possibly contradicted ones carry their notes
// (specs/memory-review-corrections.md).

import { resolveRelativeDate } from "@orvlet/shared/relative-time-recall";
import { checkReviewFeedbackMemories } from "../../memory/review-feedback-checks.js";
import {
  MEMORY_RECALL_DEFAULT_LIMIT,
  MemoryRecallInputSchema,
  MemoryReflectInputSchema,
  type MemoryToolOutput,
} from "@orvlet/contracts";

import { isRecalledTextExcluded } from "../../memory/exclusions.js";
import { diversifyRankedMemories } from "../../memory/diversify.js";
import { fuseMemoryRanks, memorySimilarityScores } from "../../memory/hybrid-recall.js";
import { buildMemoryView, recalledBlockInput } from "../../memory/memory-views.js";
import { memoryProviderWorkspaceKey, type RecalledMemory } from "../../memory/provider.js";
import { rankMemories } from "../../memory/ranking.js";
import { memoryEventStatus } from "../../memory/temporal.js";
import type { ToolHandler } from "../types.js";
import { cutOpenedBody, formatPathsResult } from "./memory-tool-paths.js";
import {
  RECALL_HEADER,
  attribute,
  describeRecord,
  failed,
  openScope,
  readyProvider,
  recalledBlock,
  unavailable,
} from "./memory-tool-support.js";

export const memoryRecallHandler: ToolHandler = async (input, context) => {
  const parsed = MemoryRecallInputSchema.parse(input);
  const scope = await openScope(context);
  if (!scope) return unavailable();
  try {
    const limit = parsed.limit ?? MEMORY_RECALL_DEFAULT_LIMIT;
    const nowMs = Date.now();
    const [records, state] = await Promise.all([scope.store.list(), scope.store.readState()]);
    const view = buildMemoryView(records, state.exclusions, await checkReviewFeedbackMemories(records, scope.store.fileSystemPort, context.abortSignal));
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const dayOf = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
    const whenRange = parsed.when ? resolveRelativeDate(parsed.when, new Date(nowMs), timeZone) : undefined;
    if (parsed.when && !whenRange) {
      return { status: "success", text: `<recalled_memories query="" count="0">\nUnsupported time phrase ${attribute(parsed.when)}. Use today, yesterday, N days ago, last <weekday> or last week.\n</recalled_memories>`, names: [] } satisfies MemoryToolOutput;
    }
    // The resolved calendar date(s) are stated in the result, so the user and the model see what the phrase meant in the user's time zone.
    const whenNote = whenRange
      ? `Time filter ${attribute(parsed.when ?? "")} resolved to ${whenRange.date}${whenRange.endDate !== whenRange.date ? ` through ${whenRange.endDate}` : ""} (${timeZone}).`
      : undefined;
    const filtered = view.shown.filter((record) => {
      if (parsed.type && record.type !== parsed.type) return false;
      if (parsed.layer && record.layer !== parsed.layer) return false;
      if (whenRange) {
        const day = dayOf(record.updatedAtMs);
        if (day < whenRange.date || day > whenRange.endDate) return false;
      }
      return true;
    });
    if (parsed.open !== undefined) {
      const hit = view.shown.find((record) => record.name === parsed.open);
      if (!hit) {
        return { status: "success", text: `<recalled_memories query="" count="0">\nNo saved memory named ${attribute(parsed.open)} (it may be hidden, deleted, archived or replaced).\n</recalled_memories>`, names: [] } satisfies MemoryToolOutput;
      }
      await scope.store.recordRecall([hit.name]);
      const block = recalledBlock(recalledBlockInput(hit, view, { nowMs, body: cutOpenedBody(hit.body, parsed.maxChars) }));
      return { status: "success", text: [`<recalled_memories query="" count="1">`, RECALL_HEADER, block, "</recalled_memories>"].join("\n"), names: [hit.name] } satisfies MemoryToolOutput;
    }
    // By meaning too when the Host's knowledge encoder runs on this Mac (specs/agent-memory.md).
    const embedPort = context.knowledgeSearchPort?.embed?.bind(context.knowledgeSearchPort);
    const scores =
      parsed.query && embedPort && context.fileSystemPort && filtered.length > 0
        ? await memorySimilarityScores({
            fileSystem: context.fileSystemPort,
            memoryRoot: scope.memoryRoot,
            records: filtered,
            query: parsed.query,
            // A memory deleted after the listing never gets its vector written back.
            listedAtMs: nowMs,
            // The purpose lets the Host add the model's query/passage instruction; the cache is
            // shared with automatic recall, which sends it too (specs/memory-auto-recall.md).
            embed: (texts, purpose) =>
              embedPort({
                sessionId: String(context.sessionId),
                texts,
                ...(purpose ? { purpose } : {}),
                ...(context.abortSignal ? { abortSignal: context.abortSignal } : {}),
              }),
          }).catch(() => null)
        : null;
    const similarities = scores?.similarities ?? null;
    // Rank everything, then pick so each next memory adds information (specs/agent-memory.md).
    const everything = similarities
      ? fuseMemoryRanks({ records: filtered, query: parsed.query, similarities, usage: state.usage, nowMs, limit: filtered.length })
      : rankMemories({ records: filtered, query: parsed.query, usage: state.usage, nowMs, limit: filtered.length });
    const ranked = diversifyRankedMemories({ ranked: everything, limit, vectors: scores?.vectors ?? null });
    const unencoded = similarities ? filtered.length - similarities.size : 0;
    const rankingNote = parsed.query
      ? similarities
        ? unencoded > 0
          ? `Ranked by keywords and meaning (${unencoded} older ${unencoded === 1 ? "memory" : "memories"} by keywords only until encoded).`
          : "Ranked by keywords and meaning."
        : "Ranked by keywords (no embeddings on this Mac)."
      : undefined;
    if (parsed.mode === "paths") {
      return {
        status: "success",
        text: formatPathsResult({ query: parsed.query, memoryRoot: scope.memoryRoot, entries: ranked.map((entry) => entry.record), ...(rankingNote ? { note: rankingNote } : {}) }),
        names: ranked.map((entry) => entry.record.name),
      } satisfies MemoryToolOutput;
    }
    await scope.store.recordRecall(ranked.map((entry) => entry.record.name));
    const blocks = ranked.map((entry) => recalledBlock(recalledBlockInput(entry.record, view, { nowMs })));
    let providerWarning: string | undefined;
    const provider = readyProvider(scope);
    let providerResults: RecalledMemory[] = [];
    if (provider && parsed.query) {
      try {
        providerResults = await provider.recall({
          query: parsed.query,
          limit,
          workspaceKey: memoryProviderWorkspaceKey(scope.memoryRoot),
          signal: context.abortSignal,
        });
      } catch (error) {
        providerWarning = error instanceof Error ? error.message : String(error);
      }
    }
    const fileNames = new Set(ranked.map((entry) => entry.record.name));
    const hiddenNames = new Set(view.hidden.map((entry) => entry.record.name));
    for (const memory of providerResults) {
      // The provider's copy of a memory the user hid or deleted stays out too.
      if (fileNames.has(memory.name) || hiddenNames.has(memory.name) || isRecalledTextExcluded(memory, state.exclusions)) continue;
      blocks.push(
        recalledBlock({
          name: memory.name,
          description: memory.description,
          body: memory.body,
          ...(memory.type ? { type: memory.type } : {}),
          source: provider!.id,
        }),
      );
    }
    const count = blocks.length;
    const text =
      count === 0
        ? `<recalled_memories query="${attribute(parsed.query)}" count="0">\n${whenNote ? `${whenNote} ` : ""}No saved memory matches. Try other or fewer words.${rankingNote ? ` ${rankingNote}` : ""}\n</recalled_memories>`
        : [
            `<recalled_memories query="${attribute(parsed.query)}" count="${count}">`,
            RECALL_HEADER,
            ...(whenNote ? [whenNote] : []),
            ...(rankingNote ? [rankingNote] : []),
            ...blocks,
            "</recalled_memories>",
          ].join("\n");
    return {
      status: "success",
      text: providerWarning ? `${text}\nThe memory provider could not be asked: ${providerWarning}` : text,
      names: ranked.map((entry) => entry.record.name),
      ...(providerWarning ? { providerWarning } : {}),
    } satisfies MemoryToolOutput;
  } catch (error) {
    return failed(error, context);
  }
};

export const memoryReflectHandler: ToolHandler = async (input, context) => {
  const parsed = MemoryReflectInputSchema.parse(input);
  const focus = parsed.focus ?? "all";
  const scope = await openScope(context);
  if (!scope) return unavailable();
  try {
    const { records, state, plan } = await scope.store.plan();
    const archived = await scope.store.list({ archived: true });
    const hiddenCount = (await scope.store.list()).length - records.length;
    const lines: string[] = [
      `Memory folder: ${records.length} memories, ${archived.length} archived${hiddenCount > 0 ? `, ${hiddenCount} hidden by the user's exclusions` : ""}.`,
    ];
    if (focus === "all" || focus === "layers") {
      const layers = new Map<string, string[]>();
      for (const record of records) {
        const list = layers.get(record.layer) ?? [];
        list.push(record.name);
        layers.set(record.layer, list);
      }
      lines.push("", "Layers:");
      for (const layer of ["pinned", "identity", "semantic", "episodic"]) {
        const names = layers.get(layer) ?? [];
        lines.push(`- ${layer}: ${names.length}${names.length ? ` (${names.slice(0, 20).join(", ")})` : ""}`);
      }
      const types = new Map<string, number>();
      for (const record of records) types.set(record.type ?? "untyped", (types.get(record.type ?? "untyped") ?? 0) + 1);
      lines.push(`Types: ${[...types].map(([type, count]) => `${type} ${count}`).join(", ") || "none"}`);
      const dated = records
        .map((record) => ({ record, status: memoryEventStatus(record.event, Date.now()) }))
        .filter((entry) => entry.status !== undefined);
      if (dated.length) {
        lines.push("", "Dated memories:");
        for (const { record, status } of dated.slice(0, 30)) lines.push(`- ${record.name}: ${status!.label}`);
      }
    }
    if (focus === "all" || focus === "duplicates") {
      lines.push("", plan.merges.length ? "Near-duplicates to merge (MemoryEdit consolidate):" : "No near-duplicates.");
      for (const group of plan.merges) lines.push(`- keep ${group.keep}; merge ${group.merge.join(", ")}`);
    }
    if (focus === "all" || focus === "decayed") {
      lines.push("", plan.decayed.length ? "Faded episodic memories to archive (MemoryEdit consolidate):" : "No faded episodic memories.");
      for (const name of plan.decayed) lines.push(`- ${name}`);
      if (plan.expired.length) lines.push("Low-value notes to archive (never recalled, idle for a year):");
      for (const name of plan.expired) lines.push(`- ${name}`);
    }
    if (focus === "all" || focus === "conflicts") {
      lines.push(
        "",
        plan.conflicts.length
          ? "Possibly conflicting notes (correct with MemoryEdit update, or MemoryRetain with supersedes):"
          : "No conflicting notes found.",
      );
      for (const conflict of plan.conflicts) lines.push(`- ${conflict.names.join(" vs ")} (newer: ${conflict.newer}): ${conflict.reason}`);
    }
    if (focus === "all") {
      const strongest = [...records].sort((left, right) => right.salience - left.salience).slice(0, 5);
      if (strongest.length) lines.push("", `Most salient: ${strongest.map(describeRecord).join("; ")}`);
      lines.push(
        "",
        state.lastConsolidatedAt
          ? `Last consolidation: ${new Date(state.lastConsolidatedAt).toISOString()}.`
          : "Not consolidated yet.",
      );
      lines.push(
        scope.provider.status === "ready"
          ? `Memory provider: ${scope.provider.provider.id} (command, in addition to the memory files).`
          : scope.provider.status === "invalid"
            ? `Memory provider disabled: ${scope.provider.error}`
            : "Memory provider: memory files only.",
      );
    }
    return { status: "success", text: lines.join("\n") } satisfies MemoryToolOutput;
  } catch (error) {
    return failed(error, context);
  }
};
