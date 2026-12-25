// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 1066 real-engine acceptance (specs/speculative-edits.md, "Verification"). The Host editor
// service talks to a real Orvlet Engine serving a real local model. It is driven by the engine's
// `Row1066EditorEngineAcceptanceTests`, which loads the target with and without a draft model and
// sets ORVLET_1066_* variables; without them every case here skips. It writes one JSON report.
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { EditSuggestionRequest, EditSuggestionResult } from "@orvlet/shared";
import { EDIT_REGION_END, EDIT_REGION_START } from "@orvlet/shared";
import { createEditorCompletionService, type CompletionProviderFacts } from "../src/editor-completions/editorCompletionService.js";

const env = process.env;
const baseUrl = env.ORVLET_1066_BASE_URL;
const token = env.ORVLET_1066_TOKEN;
const modelId = env.ORVLET_1066_MODEL;
const phase = env.ORVLET_1066_PHASE as "ordinary" | "draft" | undefined;
const reportPath = env.ORVLET_1066_REPORT;
const skip = !(baseUrl?.startsWith("http://127.0.0.1:") && token && modelId && reportPath && (phase === "ordinary" || phase === "draft"))
  ? "set ORVLET_1066_BASE_URL, ORVLET_1066_TOKEN, ORVLET_1066_MODEL, ORVLET_1066_PHASE and ORVLET_1066_REPORT (run by the engine acceptance)"
  : false;
/** Measured repetitions per case (ORVLET_1066_REPETITIONS, default 3); when set, the long case repeats too. */
const repetitions = Number(env.ORVLET_1066_REPETITIONS ?? 3);
const longRepetitions = env.ORVLET_1066_REPETITIONS ? repetitions : 1;

interface EditCase {
  name: string; fileName: string; languageId: string; before: string; region: string; after: string;
  recentEdits: Array<{ before: string; after: string }>;
  /**
   * The exact intended region after the edit. Quality is reported as an exact line-by-line match
   * (trailing whitespace ignored), so an answer that drops, adds or reorders lines does not count.
   * It is reported, never used to qualify target-verified output.
   */
  expected: string;
  /** The older, weaker check (the rename appears and the old name is gone); reported separately. */
  renameApplied: (region: string) => boolean;
}

const renameLines = Array.from({ length: 6 }, (_, index) => `    total += order.items[${index}].price * order.items[${index}].quantity`);
const cases: EditCase[] = [
  { name: "python-rename", fileName: "orders.py", languageId: "python",
    before: "def summarize(orders):\n    running_sum = 0\n",
    region: "    count = 0\n    for order in orders:\n        if order[\"status\"] == \"paid\":\n            total += order[\"amount\"]\n            count += 1\n    average = total / count if count else 0\n    return {\"total\": total, \"count\": count, \"average\": average}\n",
    after: "", recentEdits: [{ before: "    total = 0", after: "    running_sum = 0" }],
    expected: "    count = 0\n    for order in orders:\n        if order[\"status\"] == \"paid\":\n            running_sum += order[\"amount\"]\n            count += 1\n    average = running_sum / count if count else 0\n    return {\"total\": running_sum, \"count\": count, \"average\": average}\n",
    renameApplied: (region) => region.includes("running_sum +=") && !/\btotal \+=/u.test(region) },
  { name: "typescript-call-rename", fileName: "users.ts", languageId: "typescript",
    before: "import { loadUser } from \"./api\";\n\nexport async function profiles(ids: number[]) {\n",
    region: "  const first = await fetchUser(ids[0]);\n  const second = await fetchUser(ids[1]);\n  const third = await fetchUser(ids[2]);\n  return [first, second, third];\n",
    after: "}\n", recentEdits: [{ before: "import { fetchUser } from \"./api\";", after: "import { loadUser } from \"./api\";" }],
    expected: "  const first = await loadUser(ids[0]);\n  const second = await loadUser(ids[1]);\n  const third = await loadUser(ids[2]);\n  return [first, second, third];\n",
    renameApplied: (region) => (region.match(/loadUser\(/gu) ?? []).length === 3 && !region.includes("fetchUser") },
  { name: "typescript-const", fileName: "config.ts", languageId: "typescript",
    before: "export function settings() {\n  const host = \"localhost\";\n",
    region: "  let port = 8080;\n  let secure = false;\n  let retries = 3;\n  return { host, port, secure, retries };\n",
    after: "}\n", recentEdits: [{ before: "  let host = \"localhost\";", after: "  const host = \"localhost\";" }],
    expected: "  const port = 8080;\n  const secure = false;\n  const retries = 3;\n  return { host, port, secure, retries };\n",
    renameApplied: (region) => !/\blet\b/u.test(region) && (region.match(/\bconst\b/gu) ?? []).length === 3 },
];
/** A long region so a cancelled request would otherwise keep the engine busy for seconds. */
const longCase: EditCase = { name: "long-rename", fileName: "cart.py", languageId: "python",
  before: "def cart_total(order):\n    subtotal = 0\n",
  region: `${Array.from({ length: 8 }, () => renameLines.join("\n")).join("\n")}\n    return total\n`,
  after: "", recentEdits: [{ before: "    total = 0", after: "    subtotal = 0" }],
  expected: `${Array.from({ length: 8 }, () => renameLines.join("\n")).join("\n").replaceAll("    total +=", "    subtotal +=")}\n    return subtotal\n`,
  renameApplied: (region) => region.includes("subtotal +=") && !/\btotal \+=/u.test(region) };

/** Lines with trailing whitespace removed and trailing empty lines dropped. */
const lines = (text: string) => { const all = text.split("\n").map((line) => line.trimEnd()); while (all.at(-1) === "") all.pop(); return all; };
/** Exact intended edit: every line equal, nothing dropped or added. */
const editMatchesExactly = (region: string, expected: string) => {
  const [got, want] = [lines(region), lines(expected)];
  return got.length === want.length && got.every((line, index) => line === want[index]);
};

const median = (values: number[]) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.floor(sorted.length / 2)]!; };

async function engineChat(body: Record<string, unknown>, signal?: AbortSignal) {
  const started = performance.now();
  const response = await fetch(`${baseUrl}/chat/completions`, { method: "POST", signal, redirect: "error",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const json = await response.json() as { choices?: Array<{ message?: { content?: string }; finish_reason?: string }>; usage?: Record<string, unknown> };
  assert.equal(response.status, 200, JSON.stringify(json).slice(0, 400));
  return { text: json.choices?.[0]?.message?.content ?? "", finish: json.choices?.[0]?.finish_reason ?? null,
    usage: json.usage ?? {}, ms: performance.now() - started };
}

test("1066 quality check: an edit that drops lines does not match", () => {
  // The weaker predicate accepted this draft-phase answer (6 of 48 renamed lines and the return).
  const collapsed = `${renameLines.join("\n").replaceAll("    total +=", "    subtotal +=")}\n    return subtotal\n`;
  assert.equal(longCase.renameApplied(collapsed), true);
  assert.equal(editMatchesExactly(collapsed, longCase.expected), false);
  assert.equal(editMatchesExactly(longCase.expected.replace("\n", "  \n"), longCase.expected), true, "trailing whitespace is ignored");
  for (const item of [...cases, longCase]) {
    assert.equal(editMatchesExactly(item.region, item.expected), false, `${item.name}: the unedited region is not the edit`);
    assert.equal(item.renameApplied(item.expected), true, `${item.name}: the exact edit also passes the weak check`);
  }
});

test("1066 real engine: editor speculation gives target-verified output, measured", { skip }, async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "orvlet-1066-")));
  const prior = phase === "draft" && env.ORVLET_1066_PRIOR ? JSON.parse(await readFile(env.ORVLET_1066_PRIOR, "utf8")) as Record<string, any> : undefined;
  const raw: Array<{ body: Record<string, unknown>; response: any }> = [];
  let dispatched: (() => void) | undefined;
  const provider: CompletionProviderFacts = { providerId: "orvlet-engine", name: "Orvlet Engine", apiType: "openai-chat-completions",
    baseUrl: baseUrl!, local: true, keyless: false, engine: true, privacyFilter: false };
  const service = createEditorCompletionService({
    currentModel: async () => ({ providerId: provider.providerId, modelId: modelId! }),
    describeProvider: () => provider,
    generateText: async () => { throw Error("The engine path must serve every edit request in this acceptance."); },
    engineEndpoint: async () => ({ baseUrl: baseUrl!, token: token! }),
    fetch: async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      dispatched?.();
      const response = await fetch(url, init);
      const json = await response.clone().json().catch(() => null);
      raw.push({ body, response: json });
      return response;
    },
  });
  const request = async (item: EditCase, requestId: string): Promise<EditSuggestionRequest> => {
    const path = join(workspace, item.fileName);
    await writeFile(path, item.before + item.region + item.after);
    return { requestId, workspacePath: workspace, path, fileName: item.fileName, languageId: item.languageId,
      before: item.before, region: item.region, after: item.after, cursor: 0, recentEdits: item.recentEdits };
  };
  /** One editor suggestion with its exact sent body and the engine's raw answer. */
  const suggest = async (item: EditCase, requestId: string) => {
    const before = raw.length;
    const started = performance.now();
    const result: EditSuggestionResult = await service.suggestEdit(await request(item, requestId));
    const ms = performance.now() - started;
    assert.equal(raw.length, before + 1, "exactly one engine request per suggestion, no retry");
    const exchange = raw.at(-1)!;
    // The only accepted refusal is the collapse guard (specs/edit-suggestions.md): an answer that kept
    // fewer than half the lines of a long region is no suggestion.
    const answered = String(exchange.response?.choices?.[0]?.message?.content ?? "");
    const collapseRefused = result.status === "empty" && lines(item.region).length >= 8
      && lines(answered.split(EDIT_REGION_START).at(-1)!.split(EDIT_REGION_END)[0]!).length * 2 < lines(item.region).length;
    assert.ok(result.status === "ok" || collapseRefused, `${item.name}: ${JSON.stringify(result)} after ${Math.round(ms)} ms`);
    assert.deepEqual(exchange.body.prediction, { type: "content", content: item.region }, "the original region is the proposal source");
    return { result, ms, collapseRefused, body: exchange.body, text: exchange.response?.choices?.[0]?.message?.content as string,
      finish: exchange.response?.choices?.[0]?.finish_reason as string, usage: exchange.response?.usage as Record<string, unknown> };
  };
  const withoutPrediction = (body: Record<string, unknown>) => { const { prediction: _ignored, ...rest } = body; return rest; };

  const report: Record<string, any> = { phase, model: modelId, repetitions, longRepetitions,
    ...(phase === "draft" ? { draftDepth: Number(env.ORVLET_1066_DRAFT_TOKENS ?? 3) } : {}), cases: {} };
  const divergences: Array<Record<string, unknown>> = [];
  /**
   * The target's own greedy decision where an output first differs: ordinary decoding with
   * log-probabilities (never speculative), its top two candidates at the token covering `offset`
   * and the smallest top-1/top-2 margins of the whole answer.
   */
  const targetMargin = async (body: Record<string, unknown>, offset: number, targetText: string) => {
    const response = await fetch(`${baseUrl}/chat/completions`, { method: "POST", redirect: "error",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ ...body, logprobs: true, top_logprobs: 2 }) });
    const json = await response.json() as any;
    const entries = (json.choices?.[0]?.logprobs?.content ?? []) as Array<{ token: string; logprob: number; top_logprobs: Array<{ token: string; logprob: number }> }>;
    let position = 0;
    const scored = entries.map((entry, index) => {
      const start = position;
      position += entry.token.length;
      const [a, b] = entry.top_logprobs;
      return { index, start, token: entry.token, top: entry.top_logprobs, margin: a && b ? a.logprob - b.logprob : null };
    });
    return { status: response.status, sameTextAsTarget: json.choices?.[0]?.message?.content === targetText, atDivergence: scored.find((entry) => entry.start + entry.token.length > offset) ?? null,
      smallestMargins: scored.filter((entry) => entry.margin !== null).sort((x, y) => x.margin! - y.margin!).slice(0, 5) };
  };
  try {
    // Warm the model and prompt path once; not measured.
    await suggest(cases[0]!, "warm-up");
    for (const item of [...cases, longCase]) {
      const runs = item === longCase ? longRepetitions : repetitions;
      const predicted: Awaited<ReturnType<typeof suggest>>[] = [];
      const plain: Awaited<ReturnType<typeof engineChat>>[] = [];
      for (let index = 0; index < runs; index++) {
        predicted.push(await suggest(item, `${item.name}-${index}`));
        plain.push(await engineChat(withoutPrediction(predicted.at(-1)!.body)));
      }
      const first = predicted[0]!;
      for (const run of predicted) {
        assert.equal(run.text, plain[0]!.text, `${item.name}: speculative text equals the ordinary target text`);
        assert.equal(run.finish, plain[0]!.finish);
        assert.equal(run.usage.completion_tokens, plain[0]!.usage.completion_tokens);
      }
      for (const run of plain) assert.equal(run.text, plain[0]!.text, `${item.name}: ordinary greedy output is deterministic`);
      const speculation = first.result.status === "ok" ? first.result.speculation : undefined;
      for (const run of predicted) assert.equal(run.result.status, first.result.status, `${item.name}: the same answer is handled the same way`);
      if (phase === "ordinary") {
        assert.ok(first.collapseRefused || speculation?.mechanism === "original-text", `${item.name}: the original-text verifier ran`);
        assert.ok("completion_tokens_details" in first.usage && !("speculative_decoding" in first.usage));
        assert.ok(!("completion_tokens_details" in plain[0]!.usage), "no prediction counters without a prediction");
      } else {
        assert.equal((first.usage.speculative_decoding as { method?: string } | undefined)?.method, "draft-model", `${item.name}: the resident draft verifier ran`);
        assert.ok(first.collapseRefused || speculation?.draftModelId);
        const ordinary = prior?.cases?.[item.name];
        assert.ok(ordinary, `${item.name}: ordinary-phase result present`);
        if (first.text !== ordinary.ordinaryText || first.finish !== ordinary.ordinaryFinish) {
          let offset = 0;
          while (offset < first.text.length && first.text[offset] === ordinary.ordinaryText[offset]) offset++;
          divergences.push({ name: item.name, offset, prompt: (first.body.messages as Array<{ content: string }>)[0]!.content,
            maxTokens: first.body.max_tokens, draftText: first.text, draftFinish: first.finish,
            targetFinish: ordinary.ordinaryFinish, targetMargin: await targetMargin(withoutPrediction(first.body), offset, ordinary.ordinaryText) });
        }
      }
      const region = first.result.status === "ok" ? first.result.region : null;
      report.cases[item.name] = {
        status: first.result.status, region, editMatchesExpectation: region !== null && editMatchesExactly(region, item.expected),
        renameApplied: region !== null && item.renameApplied(region), collapseRefused: first.collapseRefused,
        regionLines: region === null ? null : lines(region).length, expectedLines: lines(item.expected).length,
        ordinaryText: plain[0]!.text, ordinaryFinish: plain[0]!.finish, completionTokens: plain[0]!.usage.completion_tokens,
        speculation: speculation ?? null, engineUsage: first.usage, speculationPerRun: predicted.map((run) => run.result.status === "ok" ? run.result.speculation ?? null : null),
        resultLatencyMs: predicted.map((run) => run.result.status === "ok" ? Math.round(run.result.latencyMs) : null),
        speculativeMs: predicted.map((run) => Math.round(run.ms)), ordinaryMs: plain.map((run) => Math.round(run.ms)),
        medianSpeculativeMs: Math.round(median(predicted.map((run) => run.ms))), medianOrdinaryMs: Math.round(median(plain.map((run) => run.ms))),
        exactTextEquality: phase === "ordinary" || first.text === prior?.cases?.[item.name]?.ordinaryText,
        // The draft phase's own "ordinary" requests still run on the draft-loaded engine, which serves
        // them through the draft verifier too. The plain target is the target loaded without a draft
        // (the ordinary phase of the same acceptance run).
        ...(phase === "draft" ? {
          plainTargetMs: prior?.cases?.[item.name]?.ordinaryMs ?? null,
          medianPlainTargetMs: prior?.cases?.[item.name]?.medianOrdinaryMs ?? null,
          originalTextMedianMs: prior?.cases?.[item.name]?.medianSpeculativeMs ?? null,
          draftOverPlainTarget: prior?.cases?.[item.name]?.medianOrdinaryMs
            ? Number((median(predicted.map((run) => run.ms)) / prior.cases[item.name].medianOrdinaryMs).toFixed(3)) : null,
        } : {
          originalTextOverPlainTarget: Number((median(predicted.map((run) => run.ms)) / median(plain.map((run) => run.ms))).toFixed(3)),
        }),
      };
    }

    // Maximum-token and stop boundaries with and without the proposal.
    const base = { ...withoutPrediction(raw.at(-1)!.body) };
    const reference = await engineChat(base);
    const short = { ...base, max_tokens: 7 };
    const [shortWith, shortWithout] = [await engineChat({ ...short, prediction: { type: "content", content: longCase.region } }), await engineChat(short)];
    assert.equal(shortWith.text, shortWithout.text);
    assert.equal(shortWith.finish, "length");
    assert.equal(shortWithout.finish, "length");
    assert.equal(shortWith.usage.completion_tokens, 7);
    const stop = reference.text.slice(Math.floor(reference.text.length * 0.4)).match(/subtotal \+=/u)?.[0] ?? "\n";
    const stopAt = reference.text.indexOf(stop, Math.floor(reference.text.length * 0.4));
    const [stopWith, stopWithout] = [await engineChat({ ...base, stop: [stop], prediction: { type: "content", content: longCase.region } }), await engineChat({ ...base, stop: [stop] })];
    assert.equal(stopWith.text, stopWithout.text);
    assert.equal(stopWith.finish, "stop");
    assert.ok(!stopWith.text.includes(stop) || stopWith.text.length < reference.text.length);
    report.boundaries = { maxTokens: { tokens: 7, text: shortWith.text, finish: shortWith.finish, usage: shortWith.usage },
      stop: { stop, referenceIndex: stopAt, textLength: stopWith.text.length, finish: stopWith.finish, usage: stopWith.usage } };

    // Cancellation of a long editor request: the Host returns `cancelled` promptly and the engine is
    // free for the next request instead of finishing the abandoned rewrite.
    const probe = { ...base, max_tokens: 8 };
    const idleProbe = await engineChat(probe);
    const sent = new Promise<void>((settle) => { dispatched = settle; });
    const pending = service.suggestEdit(await request(longCase, "long-cancel"));
    await sent;
    dispatched = undefined;
    await new Promise((settle) => setTimeout(settle, 600));
    const cancelAt = performance.now();
    await service.cancel({ requestId: "long-cancel" });
    const cancelled = await pending;
    const cancelReturnMs = performance.now() - cancelAt;
    assert.deepEqual(cancelled, { status: "cancelled" });
    const afterCancel = await engineChat(probe);
    const full = report.cases[longCase.name];
    const probeCached = (afterCancel.usage.prompt_tokens_details as { cached_tokens?: number } | undefined)?.cached_tokens;
    report.cancellationProbe = { probeAfterCancelMs: Math.round(afterCancel.ms), idleProbeMs: Math.round(idleProbe.ms),
      promptTokens: afterCancel.usage.prompt_tokens, cachedTokens: probeCached ?? null };
    // The cancelled request stopped and left the prompt prefix it evaluated for the next request
    // (specs/speculative-edits.md, "Cancellation"); a lost prefix forces a full re-prefill.
    assert.equal(probeCached, afterCancel.usage.prompt_tokens, "the next request reuses the cancelled request's prompt prefix");
    assert.ok(afterCancel.ms < Math.max(2_000, full.medianSpeculativeMs / 2),
      `the next request waited ${Math.round(afterCancel.ms)} ms; the abandoned rewrite was not stopped`);
    report.cancellation = { cancelAfterMs: 600, cancelReturnMs: Math.round(cancelReturnMs), idleProbeMs: Math.round(idleProbe.ms),
      probeAfterCancelMs: Math.round(afterCancel.ms), probeCachedTokens: probeCached ?? null,
      uncancelledLongRewriteMs: full.medianSpeculativeMs, probeText: afterCancel.text };
    // A draft-phase difference from the target loaded without a draft is recorded here and must be
    // proved target-verified by the engine test (specs/speculative-edits.md, "Target-verified output").
    report.divergences = divergences;
    report.pass = true;
  } finally {
    await writeFile(reportPath!, JSON.stringify(report, null, 2));
    await rm(workspace, { recursive: true, force: true });
  }
});
