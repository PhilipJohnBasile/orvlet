// Run with: ORVLET_PRIVACY_NEURAL_CHECKPOINT=<token classifier folder> [ORVLET_ENGINE_EXECUTABLE=<binary>] \
//   [ORVLET_RECEIPT_DIR=<dir>] pnpm exec tsx --test tests/privacy-neural-engine-row1493.test.ts
// Row 1493 (specs/privacy-filter.md, "Neural detection"): the privacy filter's optional local neural
// lane, for real. The built Orvlet Engine runs the token classifier (task `token-classify`) on this
// Mac's GPU; its labels are compared with an independent CPU float64 reference
// (tests/fixtures/privacy-neural/reference-token-classify.py, original tokenizers + NumPy). Labelled
// synthetic spans (people, places, organizations and ID numbers in prose, Unicode names, public names,
// spans next to and overlapping deterministic detections, long text, code-heavy negatives) measure
// precision and recall per category, latency and engine memory. The real filter executor then masks
// a request with both lanes, keeps placeholder identity across requests, and falls back to the
// deterministic detectors, visibly, when the engine is gone. Skipped unless the checkpoint is set.
// The versioned evaluation set tests/fixtures/privacy-filter/neural-eval-v1.json (specs/privacy-filter.md,
// "Neural evaluation set") is measured too: per-category and per-group precision/recall, false positives
// and negatives before and after the deterministic merge, plaintext left in the masked request, latency
// per KiB and engine resident memory. With the engine gone the default refuses the request (fail closed)
// and only requireDetection: false falls back.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
// The same module instance the adapter reads its invocation context from.
import { runWithModelInvocationContext, type ModelPrivacyNeuralReport } from "../apps/orvlet-cli/packages/adapters/node_modules/@orvlet/contracts/dist/index.js";
import { withPrivacyFilter } from "../apps/orvlet-cli/packages/adapters/src/model/privacy-filter-executor.ts";
import { PrivacyFilterTaskStore } from "../apps/orvlet-cli/packages/adapters/src/model/privacy-filter-store.ts";
import { createOrvletEngineNeuralDetector } from "../apps/orvlet-cli/packages/adapters/src/model/privacy-neural-detector.ts";
import { detectPrivacyFilterSpans, evaluateNeuralSpans, PRIVACY_FILTER_CATEGORIES, type NeuralSpan, type PrivacyFilterNeuralCategory } from "../packages/shared/src/privacy-filter/index.ts";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";

const CHECKPOINT = process.env.ORVLET_PRIVACY_NEURAL_CHECKPOINT;
const RECEIPT_DIR = process.env.ORVLET_RECEIPT_DIR;
const repo = resolve(import.meta.dirname, "..");
const ENGINE = process.env.ORVLET_ENGINE_EXECUTABLE ?? join(repo, "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
const CATEGORIES: PrivacyFilterNeuralCategory[] = ["person", "location", "organization", "id_number"];

interface Gold { start: number; end: number; category: PrivacyFilterNeuralCategory }
interface Sample { id: string; text: string; gold: Gold[] }

/** Builds a sample from parts: strings are plain text, tuples are labelled spans. */
function sample(id: string, parts: Array<string | [string, PrivacyFilterNeuralCategory]>): Sample {
  let text = "";
  const gold: Gold[] = [];
  for (const part of parts) {
    if (typeof part === "string") text += part;
    else {
      gold.push({ start: text.length, end: text.length + part[0].length, category: part[1] });
      text += part[0];
    }
  }
  return { id, text, gold };
}

// Synthetic people, places and numbers written for this test; public names are well-known figures.
const PEOPLE = ["Dana Whitfield", "Marcus Okafor", "Priya Raman", "Tomás Herrera", "Zoë Lindqvist", "Hiroshi Tanaka", "Amara Nwosu", "Olivia Brennan"];
const CITIES = ["Springfield", "Rotterdam", "Nairobi", "Valparaíso", "Osaka", "Brisbane", "Montreal", "Kraków"];
const ORGS = ["Northwind Logistics", "Bluepeak Analytics", "Harbor Mutual Insurance", "Greenleaf Medical Group"];
const STREETS = ["12 Elm Street", "48 Harbor Road", "301 Pine Avenue", "7 Mill Lane"];
function corpus(): Sample[] {
  const samples: Sample[] = [];
  PEOPLE.forEach((person, index) => {
    const city = CITIES[index % CITIES.length]!;
    const org = ORGS[index % ORGS.length]!;
    samples.push(sample(`prose-${index}`, ["Please forward the contract to ", [person, "person"], " at ", [org, "organization"], " in ", [city, "location"], " before Friday."]));
    samples.push(sample(`address-${index}`, [[person, "person"], " moved to ", [STREETS[index % STREETS.length]!, "location"], ", ", [city, "location"], " last month."]));
  });
  samples.push(sample("passport", ["The traveller's passport number is ", ["X4821937", "id_number"], " and it expires in 2031."]));
  samples.push(sample("license", ["Driver license ", ["D482-1937-5521", "id_number"], " was issued to ", ["Olivia Brennan", "person"], "."]));
  samples.push(sample("public", [["Barack Obama", "person"], " spoke in ", ["Chicago", "location"], " about ", ["NASA", "organization"], " funding."]));
  samples.push(sample("email-overlap", ["Write to ", ["Dana Whitfield", "person"], " (dana.whitfield@example.com) about the invoice."]));
  samples.push(sample("unicode", ["Meeting with ", ["José Núñez", "person"], " and ", ["Søren Kierkegaard", "person"], " in ", ["Málaga", "location"], "."]));
  // Code-heavy negatives: nothing here identifies a person, place or organization.
  samples.push(sample("code-1", ["const parser = createParser({ strict: true });\nexport function parse(input: string) { return parser.run(input.trim()); }"]));
  samples.push(sample("code-2", ["git commit -m \"Fix race in scheduler\" && pnpm test --filter ./packages/core"]));
  samples.push(sample("code-3", ["SELECT id, created_at FROM orders WHERE status = 'open' ORDER BY created_at DESC LIMIT 50;"]));
  samples.push(sample("code-4", ["for (let index = 0; index < items.length; index++) { total += items[index].price * items[index].quantity; }"]));
  // Long text: many repetitions with a name near the end (window cutting and offsets).
  const filler = "The build finished without warnings and the cache was warm. ".repeat(60);
  samples.push(sample("long", [filler, "Ask ", ["Priya Raman", "person"], " to review it."]));
  return samples;
}

interface EvalSet { version: number; samples: Array<Sample & { group: string; language: string }> }

/** Exact-match false positives and negatives per category, and gold spans with no overlapping prediction. */
function errorCounts(gold: readonly Gold[], predicted: readonly Pick<NeuralSpan, "start" | "end" | "category">[]) {
  return Object.fromEntries(CATEGORIES.map((category) => {
    const g = gold.filter((span) => span.category === category);
    const p = predicted.filter((span) => span.category === category);
    const same = (a: { start: number; end: number }, b: { start: number; end: number }) => a.start === b.start && a.end === b.end;
    const touches = (a: { start: number; end: number }, b: { start: number; end: number }) => a.start < b.end && b.start < a.end;
    return [category, {
      falsePositives: p.filter((span) => !g.some((item) => same(item, span))).length,
      falseNegatives: g.filter((item) => !p.some((span) => same(item, span))).length,
      missedEntirely: g.filter((item) => !p.some((span) => touches(item, span))).length,
      spurious: p.filter((span) => !g.some((item) => touches(item, span))).length,
    }];
  }));
}

function engineRss(pid: number | undefined): number | undefined {
  if (!pid) return undefined;
  try {
    return Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim()) * 1024;
  } catch {
    return undefined;
  }
}

test("the neural lane runs a real token classifier in the Orvlet Engine, matches a CPU reference and fails over visibly", {
  skip: !CHECKPOINT || !existsSync(ENGINE) ? "set ORVLET_PRIVACY_NEURAL_CHECKPOINT and build the release engine" : false,
  timeout: 900_000,
}, async () => {
  const state = await mkdtemp(join(tmpdir(), "orvlet-privacy-neural-"));
  const token = randomBytes(32).toString("hex");
  const engine = await startOrvletEngineProcess({
    executablePath: ENGINE,
    token,
    env: { ...process.env, MLX_ENABLE_TF32: "0" },
    engineOptions: { home: join(state, "home"), stateDirectory: join(state, "state"), promptReuse: false, idleUnloadSeconds: 0 },
    logger: { info() {}, warn() {} } as never,
    startTimeoutMs: 60_000,
  });
  const baseUrl = `http://127.0.0.1:${engine.port}/v1`;
  const endpoint = { baseUrl, headers: { authorization: `Bearer ${token}` } };
  const receipt: Record<string, unknown> = { checkpoint: CHECKPOINT, engine: ENGINE };
  try {
    const predict = async (text: string) => {
      const response = await fetch(`${baseUrl}/encoder/predict`, {
        method: "POST",
        headers: { ...endpoint.headers, "content-type": "application/json" },
        body: JSON.stringify({ model: `bert-task:${CHECKPOINT}`, task: "token-classify", text }),
      });
      const body = (await response.json()) as Record<string, unknown>;
      assert.equal(response.status, 200, JSON.stringify(body));
      return body as { input_ids: number[]; labels: string[]; predictions: Array<{ position: number; token: string; special: boolean; label: string; label_index: number; probability: number }> };
    };

    // 1. Qualification against the independent CPU reference.
    const samples = corpus();
    const texts = samples.map((item) => item.text).filter((text) => text.length < 1500);
    const textsPath = join(state, "texts.json");
    const referencePath = join(state, "reference.json");
    await writeFile(textsPath, JSON.stringify(texts));
    execFileSync("python3", ["-I", join(repo, "tests/fixtures/privacy-neural/reference-token-classify.py"), CHECKPOINT!, textsPath, referencePath], { stdio: "inherit", cwd: state });
    const reference = JSON.parse(await readFile(referencePath, "utf8")) as { labels: string[]; cases: Array<{ text: string; ids: number[]; labels: string[]; distribution: number[][] }> };
    let tokens = 0;
    let labelMismatches = 0;
    let maxProbabilityError = 0;
    for (const item of reference.cases) {
      const engineResult = await predict(item.text);
      assert.deepEqual(engineResult.input_ids, item.ids, `token ids of ${JSON.stringify(item.text.slice(0, 40))}`);
      assert.deepEqual(engineResult.labels, reference.labels);
      engineResult.predictions.forEach((prediction, position) => {
        tokens += 1;
        if (prediction.label !== item.labels[position]) labelMismatches += 1;
        maxProbabilityError = Math.max(maxProbabilityError, Math.abs(prediction.probability - item.distribution[position]![prediction.label_index]!));
      });
    }
    receipt.qualification = { texts: reference.cases.length, tokens, labelMismatches, maxProbabilityError };
    assert.equal(labelMismatches, 0, "every token's label matches the CPU reference");
    assert.ok(maxProbabilityError < 1e-3, `probabilities match the CPU reference (max error ${maxProbabilityError})`);

    // 2. Precision and recall on labelled synthetic spans, latency and memory.
    const detector = createOrvletEngineNeuralDetector({ checkpoint: CHECKPOINT!, categories: CATEGORIES, minScore: 0.6, resolveEndpoint: async () => endpoint });
    const rssBefore = engineRss(engine.pid);
    const started = performance.now();
    const found = await detector.detect(samples.map((item) => item.text));
    const elapsedMs = performance.now() - started;
    const gold = samples.flatMap((item, index) => item.gold.map((span) => ({ ...span, start: span.start + index * 100_000, end: span.end + index * 100_000 })));
    const predicted = found.flatMap((spans, index) => spans.map((span) => ({ ...span, start: span.start + index * 100_000, end: span.end + index * 100_000 })));
    const evaluation = evaluateNeuralSpans(gold, predicted);
    const codeFalsePositives = samples.flatMap((item, index) => (item.id.startsWith("code-") ? found[index]! : []));
    const totalChars = samples.reduce((sum, item) => sum + item.text.length, 0);
    receipt.evaluation = {
      samples: samples.length,
      characters: totalChars,
      elapsedMs: Math.round(elapsedMs),
      msPerKiB: Math.round((elapsedMs / (totalChars / 1024)) * 10) / 10,
      engineRssBytes: { before: rssBefore, after: engineRss(engine.pid) },
      categories: evaluation,
      codeFalsePositives: codeFalsePositives.map((span) => [span.category, span.value]),
      spans: samples.map((item, index) => ({ id: item.id, found: found[index]!.map((span: NeuralSpan) => [span.category, span.value, Math.round(span.score * 1000) / 1000]) })),
    };
    for (const spans of found) for (const span of spans) assert.ok(span.value.length > 0 && span.end > span.start);
    const long = samples.findIndex((item) => item.id === "long");
    assert.ok(found[long]!.every((span) => samples[long]!.text.slice(span.start, span.end) === span.value), "long-text spans keep exact offsets");

    // 2b. The versioned evaluation set.
    const evalSet = JSON.parse(await readFile(join(repo, "tests/fixtures/privacy-filter/neural-eval-v1.json"), "utf8")) as EvalSet;
    let rssPeak = engineRss(engine.pid) ?? 0;
    const rssEvalBefore = rssPeak;
    const sampler = setInterval(() => { rssPeak = Math.max(rssPeak, engineRss(engine.pid) ?? 0); }, 100);
    const groups = [...new Set(evalSet.samples.map((item) => item.group))];
    const evalFound = new Map<string, NeuralSpan[]>();
    const groupTiming: Record<string, { samples: number; characters: number; elapsedMs: number; msPerKiB: number }> = {};
    try {
      for (const name of groups) {
        const items = evalSet.samples.filter((item) => item.group === name);
        const t0 = performance.now();
        const spans = await detector.detect(items.map((item) => item.text));
        const ms = performance.now() - t0;
        items.forEach((item, index) => evalFound.set(item.id, spans[index]!));
        const characters = items.reduce((sum, item) => sum + item.text.length, 0);
        groupTiming[name] = { samples: items.length, characters, elapsedMs: Math.round(ms), msPerKiB: Math.round((ms / (characters / 1024)) * 10) / 10 };
      }
    } finally {
      clearInterval(sampler);
    }
    const offsetOf = new Map(evalSet.samples.map((item, index) => [item.id, index * 100_000]));
    const shift = <T extends { start: number; end: number }>(id: string, spans: readonly T[]) => spans.map((span) => ({ ...span, start: span.start + offsetOf.get(id)!, end: span.end + offsetOf.get(id)! }));
    const merged = (item: Sample) => detectPrivacyFilterSpans(item.text, { categories: PRIVACY_FILTER_CATEGORIES, terms: [], neural: evalFound.get(item.id)! })
      .filter((span) => (CATEGORIES as readonly string[]).includes(span.category)) as unknown as NeuralSpan[];
    const measure = (items: EvalSet["samples"]) => {
      const gold = items.flatMap((item) => shift(item.id, item.gold));
      const raw = items.flatMap((item) => shift(item.id, evalFound.get(item.id)!));
      const afterMerge = items.flatMap((item) => shift(item.id, merged(item)));
      return { samples: items.length, raw: evaluateNeuralSpans(gold, raw), rawErrors: errorCounts(gold, raw), afterMergeErrors: errorCounts(gold, afterMerge) };
    };
    for (const item of evalSet.samples) for (const span of evalFound.get(item.id)!) assert.equal(item.text.slice(span.start, span.end), span.value, `${item.id}: span offsets are exact`);
    // Plaintext left in the request the real executor would send (fresh task per sample, default fail closed).
    const leaks: Array<{ id: string; category: string; value: string }> = [];
    const maskedSamples: Record<string, string> = {};
    for (const item of evalSet.samples) {
      const out: string[] = [];
      const one = withPrivacyFilter({ async generateText(request: { messages: Array<{ content: unknown }> }) { out.push(String(request.messages[0]!.content)); return { text: "ok", finishReason: "stop", usage: {} } as never; }, streamText() { throw new Error("not used"); } } as never, { categories: PRIVACY_FILTER_CATEGORIES, terms: [], neural: { detector } }, new PrivacyFilterTaskStore());
      await runWithModelInvocationContext({ privacyFilter: { sessionId: `eval-${item.id}` } }, () => one.generateText({ messages: [{ role: "user", content: item.text }], tools: [], options: {} } as never));
      for (const span of item.gold) if (out[0]!.includes(span.value)) leaks.push({ id: item.id, category: span.category, value: span.value });
      if (item.text.length < 400 && ["public", "unicode-latin", "unicode-cjk", "unicode-rtl", "overlap"].includes(item.group) && !Object.keys(maskedSamples).some((key) => key.startsWith(item.group))) maskedSamples[item.id] = out[0]!;
    }
    const goldTotal = evalSet.samples.reduce((sum, item) => sum + item.gold.length, 0);
    const evalCharacters = evalSet.samples.reduce((sum, item) => sum + item.text.length, 0);
    const evalMs = Object.values(groupTiming).reduce((sum, item) => sum + item.elapsedMs, 0);
    receipt.evalSet = {
      fixture: "tests/fixtures/privacy-filter/neural-eval-v1.json",
      version: evalSet.version,
      samples: evalSet.samples.length,
      characters: evalCharacters,
      minScore: 0.6,
      overall: measure(evalSet.samples),
      byGroup: Object.fromEntries(groups.map((name) => [name, measure(evalSet.samples.filter((item) => item.group === name))])),
      timing: { elapsedMs: evalMs, msPerKiB: Math.round((evalMs / (evalCharacters / 1024)) * 10) / 10, byGroup: groupTiming },
      engineRssBytes: { before: rssEvalBefore, peak: rssPeak, after: engineRss(engine.pid) },
      maskedRequest: { goldSpans: goldTotal, plaintextLeft: leaks.length, leakRate: Math.round((leaks.length / goldTotal) * 1000) / 1000, byCategory: Object.fromEntries(CATEGORIES.map((category) => [category, leaks.filter((leak) => leak.category === category).length])), byGroup: Object.fromEntries(groups.map((name) => [name, leaks.filter((leak) => leak.id.startsWith(name === "unicode-latin" ? "accented" : name === "unicode-cjk" ? "cjk" : name === "unicode-rtl" ? "rtl" : name === "id_number" ? "id-" : name === "negative" ? "negative" : name)).length])), leaks, examples: maskedSamples },
      spans: evalSet.samples.map((item) => ({ id: item.id, found: evalFound.get(item.id)!.map((span) => [span.category, span.value, Math.round(span.score * 1000) / 1000]) })),
    };
    const longItems = evalSet.samples.filter((item) => item.group === "long");
    assert.ok(longItems.every((item) => item.text.length > 8_000));

    // 3. The real filter executor: both lanes, placeholder identity, fail-over.
    const store = new PrivacyFilterTaskStore();
    const sent: string[] = [];
    const executor = {
      async generateText(request: { messages: Array<{ content: unknown }> }) {
        sent.push(JSON.stringify(request.messages));
        return { text: "I will write to [PERSON_1] at [EMAIL_1].", finishReason: "stop", usage: {} } as never;
      },
      streamText() {
        throw new Error("not used");
      },
    };
    const reports: ModelPrivacyNeuralReport[] = [];
    const filtered = withPrivacyFilter(executor as never, { categories: ["email"], terms: [], neural: { detector } }, store);
    const call = (text: string, filter = filtered) =>
      runWithModelInvocationContext(
        { privacyFilter: { sessionId: "task-1", reportNeural: (report) => reports.push(report) } },
        () => filter.generateText({ messages: [{ role: "user", content: text }], tools: [], options: {} } as never),
      );
    const answer = await call("Please email Dana Whitfield at dana.whitfield@example.com about the Rotterdam office.");
    assert.ok(!sent[0]!.includes("Dana Whitfield"), `the name left masked: ${sent[0]}`);
    assert.ok(!sent[0]!.includes("dana.whitfield@example.com"));
    assert.match(sent[0]!, /\[PERSON_1\]/u);
    assert.equal((answer as { text: string }).text, "I will write to Dana Whitfield at dana.whitfield@example.com.", "the answer gets the real values back");
    await call("Remind Dana Whitfield tomorrow.");
    assert.match(sent[1]!, /Remind \[PERSON_1\] tomorrow/u, "the same value keeps its placeholder across requests");
    assert.deepEqual(reports.map((report) => report.status), ["ran", "ran"]);
    receipt.executor = { first: sent[0], second: sent[1] };

    // Placeholder identity across one turn of several requests (agent step, tool result, next step):
    // the same values keep their placeholders, a new value gets a new one, and the answer is restored.
    const turnStore = new PrivacyFilterTaskStore();
    const turnSent: string[] = [];
    const turnExecutor = {
      async generateText(request: { messages: Array<{ content: unknown }> }) {
        turnSent.push(JSON.stringify(request.messages));
        return { text: turnSent.length === 1 ? "Looking up [PERSON_1] and [PERSON_2]." : "Sent to [PERSON_1], [PERSON_2] and [PERSON_3] at [EMAIL_1].", finishReason: "stop", usage: {} } as never;
      },
      streamText() { throw new Error("not used"); },
    };
    const turnFilter = withPrivacyFilter(turnExecutor as never, { categories: ["email"], terms: [], neural: { detector } }, turnStore);
    const turnCall = (messages: Array<{ role: string; content: string }>) =>
      runWithModelInvocationContext({ privacyFilter: { sessionId: "turn-1" } }, () => turnFilter.generateText({ messages, tools: [], options: {} } as never));
    const ask = { role: "user", content: "Please email José Núñez and Dana Whitfield at dana.whitfield@example.com about Lisbon." };
    const firstAnswer = (await turnCall([ask])) as { text: string };
    const toolResult = { role: "user", content: "Directory lookup: Dana Whitfield (Northwind Logistics), José Núñez, and their manager Marcus Okafor." };
    const secondAnswer = (await turnCall([ask, { role: "assistant", content: firstAnswer.text }, toolResult])) as { text: string };
    const second = JSON.parse(turnSent[1]!) as Array<{ content: string }>;
    const first = JSON.parse(turnSent[0]!) as Array<{ content: string }>;
    for (const value of ["José Núñez", "Dana Whitfield", "dana.whitfield@example.com", "Marcus Okafor"]) assert.ok(!turnSent.join("\n").includes(value), `${value} never left in plaintext`);
    assert.equal(second[0]!.content, first[0]!.content, "the user's message masks identically in the next request");
    const personIn = (text: string) => [...text.matchAll(/\[PERSON_\d+\]/gu)].map((match) => match[0]);
    const askPeople = personIn(first[0]!.content);
    assert.equal(new Set(askPeople).size, 2, `two people in the ask: ${first[0]!.content}`);
    assert.deepEqual(new Set(personIn(second[1]!.content)), new Set(askPeople), `the restored answer masks back to the same placeholders: ${second[1]!.content}`);
    const toolPeople = personIn(second[2]!.content);
    assert.ok(askPeople.every((placeholder) => toolPeople.includes(placeholder)), `the tool result reuses the placeholders: ${second[2]!.content}`);
    assert.ok(toolPeople.includes("[PERSON_3]"), `a new person gets a new placeholder: ${second[2]!.content}`);
    assert.ok(!secondAnswer.text.includes("[PERSON_") && secondAnswer.text.includes("Marcus Okafor") && secondAnswer.text.includes("dana.whitfield@example.com"), `the answer is restored: ${secondAnswer.text}`);
    receipt.turnIdentity = { requests: turnSent.map((entry) => JSON.parse(entry)), answers: [firstAnswer.text, secondAnswer.text] };

    await engine.stop();
    // Default (no requireDetection): fail closed, nothing is sent.
    const closedSentBefore = sent.length;
    const closed = withPrivacyFilter(executor as never, { categories: ["email"], terms: [], neural: { detector } }, new PrivacyFilterTaskStore());
    await assert.rejects(call("Please email Marcus Okafor at marcus@example.com.", closed), /could not be checked on this Mac .*so nothing was sent/u);
    assert.equal(sent.length, closedSentBefore, "nothing reached the provider");
    assert.equal(reports.at(-1)?.status, "unavailable");
    receipt.failClosedDefault = { sentRequests: sent.length - closedSentBefore, report: reports.at(-1) };
    // Explicit opt-out: deterministic fallback, visibly.
    const fallbackStore = new PrivacyFilterTaskStore();
    const fallback = withPrivacyFilter(executor as never, { categories: ["email"], terms: [], neural: { detector, requireDetection: false } }, fallbackStore);
    await call("Please email Marcus Okafor at marcus@example.com.", fallback);
    const fallbackSent = sent.at(-1)!;
    assert.ok(!fallbackSent.includes("marcus@example.com"), "the deterministic filter still masks when the model is gone");
    assert.equal(reports.at(-1)?.status, "unavailable", "the turn is told the lane did not run");
    receipt.fallback = { sent: fallbackSent, report: reports.at(-1) };
  } finally {
    await engine.stop().catch(() => undefined);
    if (RECEIPT_DIR) {
      await mkdir(RECEIPT_DIR, { recursive: true });
      await writeFile(join(RECEIPT_DIR, "row1493-neural-engine.json"), JSON.stringify(receipt, null, 2));
    }
    await rm(state, { recursive: true, force: true });
  }
});
