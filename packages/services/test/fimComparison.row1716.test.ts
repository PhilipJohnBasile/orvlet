// Run with: pnpm exec tsx --test packages/services/test/fimComparison.row1716.test.ts
// Row 1716 (specs/inline-completion-comparison.md): the comparison service over a real Git repository
// and a scripted loopback FIM server: frozen holes from the commit, one prompt format, greedy decoding
// on the wire, scores with intervals and the registered decision, and the frozen rule.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { FIM_COMPARISON_BINS, WISP2_REPOSITORY, materializeFimHoles, scoreFimComparison, type FimComparisonContract } from "@orvlet/shared";
import { createFimComparisonService, FimComparisonError, matchFimEvalCells, type FimEvalCandidateRow } from "../src/editor-completions/fimComparisonService.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";

const run = promisify(execFile);
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" };

function sourceFile(name: string, count: number): string {
  const lines: string[] = [`// ${name}: generated fixture source.`];
  for (let index = 0; index < count; index += 1) {
    lines.push(`export function ${name}Value${index}(input: number): number {`, `  const scaled = input * ${index + 2} + ${index};`, `  return scaled > 100 ? scaled - 100 : scaled;`, "}", "");
  }
  return lines.join("\n");
}

async function repository() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-1716-")));
  const repo = join(base, "repo");
  await mkdir(join(repo, "src"), { recursive: true });
  for (const name of ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"]) await writeFile(join(repo, "src", `${name}.ts`), sourceFile(name, 30));
  await writeFile(join(repo, ".env.ts"), sourceFile("secret", 30));
  await run("git", ["init", "-q", "-b", "main"], { cwd: repo });
  await run("git", ["add", "."], { cwd: repo });
  await run("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "fixture"], { cwd: repo, env: GIT_ENV });
  // Working-tree edits after the commit are not part of the comparison.
  await writeFile(join(repo, "src", "alpha.ts"), "uncommitted text only\n".repeat(500));
  return { base, repo };
}

/** Loopback FIM server: the "good" model answers each hole exactly, the "bad" one answers nothing useful. */
async function fimServer(answers: Map<string, string>) {
  const bodies: Array<Record<string, unknown>> = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      bodies.push(body);
      const prompt = String(body.prompt);
      const text = body.model === "good-qwen-coder" ? (answers.get(prompt) ?? "") : "/* nothing */";
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ text }] }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { port: (server.address() as { port: number }).port, bodies, close: () => new Promise<void>((done) => server.close(() => done())) };
}

test("register freezes holes from the commit; a run sends the same prompt format greedily and decides by the registered rule; the rule is frozen", async () => {
  const { base, repo } = await repository();
  const answers = new Map<string, string>();
  const fim = await fimServer(answers);
  try {
    const providers = [{ providerId: "local", providerName: "Local server", modelIds: ["good-qwen-coder", WISP2_REPOSITORY, "deepseek-coder-lite", "llama-3"] }];
    const service = createFimComparisonService({
      directory: join(base, "data"),
      git: createGitCommandProvider(),
      listModels: () => providers,
      describeProvider: () => ({ providerId: "local", name: "Local server", apiType: "openai-chat-completions", baseUrl: `http://127.0.0.1:${fim.port}/v1`, local: true, keyless: true, privacyFilter: false, engine: false }),
    });
    const options = await service.listModels();
    assert.deepEqual(options.map((option) => option.format ?? "none"), ["qwen", "qwen", "deepseek", "none"]);
    await assert.rejects(
      service.register({ workspacePath: repo, models: [{ providerId: "local", modelId: "good-qwen-coder" }, { providerId: "local", modelId: "deepseek-coder-lite" }], perBin: 5 }),
      /same fill-in-the-middle prompt format/u,
    );
    const models = [{ providerId: "local", modelId: WISP2_REPOSITORY }, { providerId: "local", modelId: "good-qwen-coder" }];
    const registered = await service.register({ workspacePath: repo, models, perBin: 5, seed: 7 });
    const contract = registered.contract!;
    assert.equal(contract.holes, 20);
    assert.deepEqual(contract.holesPerBin, Object.fromEntries(FIM_COMPARISON_BINS.map((bin) => [bin.name, 5])));
    assert.match(contract.commit, /^[0-9a-f]{40}$/u);
    assert.equal(contract.format, "qwen");
    const holes = (await readFile(join(base, "data", (await readdirOne(join(base, "data"))), registered.contractHash!, "holes.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { path: string; prefix: string; suffix: string; target: string });
    assert.ok(holes.every((hole) => hole.path.startsWith("src/")), "the secret-named file is never used");
    assert.ok(holes.every((hole) => !hole.prefix.includes("uncommitted text only")), "holes come from the commit");
    for (const hole of holes) answers.set(`<|fim_prefix|>${hole.prefix}<|fim_suffix|>${hole.suffix}<|fim_middle|>`, `${hole.target}\nextra`);
    // Registering the same request again before results is allowed and gives the same holes.
    const again = await service.register({ workspacePath: repo, models, perBin: 5, seed: 7 });
    assert.equal(again.contract!.holeSetHash, contract.holeSetHash);

    const done = await service.run({ workspacePath: repo, contractHash: again.contractHash! });
    const results = done.results!;
    assert.equal(fim.bodies.length, 40);
    assert.ok(fim.bodies.every((body) => body.temperature === 0 && body.top_p === 1 && body.stream === false && String(body.prompt).startsWith("<|fim_prefix|>")));
    assert.ok(fim.bodies.every((body) => Array.isArray(body.stop) && (body.stop as string[]).includes("<|fim_middle|>")));
    const [bad, good] = results.models;
    assert.equal(good!.overall.estimate, 1);
    assert.equal(bad!.overall.estimate, 0);
    for (const bin of FIM_COMPARISON_BINS) assert.deepEqual([good!.bins[bin.name]!.exact, good!.bins[bin.name]!.holes], [5, 5]);
    assert.ok(results.deltas[0]!.delta.low > 0);
    assert.equal(results.decision.changed, true);
    assert.equal(results.decision.adopt.modelId, "good-qwen-coder");

    await assert.rejects(service.run({ workspacePath: repo, contractHash: again.contractHash! }), /runs once/u);
    await assert.rejects(service.register({ workspacePath: repo, models, perBin: 10 }), /Results exist for the registered comparison, so its rule cannot change/u);
    const fresh = await service.register({ workspacePath: repo, models, perBin: 10, startNew: true });
    assert.notEqual(fresh.contractHash, again.contractHash);
    assert.equal(fresh.results, undefined);
    // The old results are kept on disk.
    assert.ok(JSON.parse(await readFile(join(base, "data", await readdirOne(join(base, "data")), again.contractHash!, "results.json"), "utf8")).decision);
    // A changed hole file is refused.
    const folder = join(base, "data", await readdirOne(join(base, "data")), fresh.contractHash!);
    await writeFile(join(folder, "holes.jsonl"), (await readFile(join(folder, "holes.jsonl"), "utf8")).replace(/"target":"/u, '"target":"X'));
    await assert.rejects(service.run({ workspacePath: repo, contractHash: fresh.contractHash! }), /hole set was changed/u);
  } finally {
    await fim.close();
    await rm(base, { recursive: true, force: true });
  }
});

async function readdirOne(dir: string): Promise<string> {
  const { readdir } = await import("node:fs/promises");
  const entries = await readdir(dir);
  assert.equal(entries.length, 1);
  return entries[0]!;
}

test("no candidate beats the baseline when the intervals overlap 0", () => {
  const holes = materializeFimHoles(
    ["a", "b", "c", "d"].map((name) => ({ path: `${name}.ts`, text: sourceFile(name, 20) })),
    { perBin: 4, contractId: "orvlet-fim-comparison-v1", hash: (text) => Buffer.from(text).toString("hex").slice(-64).padStart(64, "0") },
  );
  assert.equal(holes.length, 16);
  const contract = { models: [{ providerId: "p", modelId: "base" }, { providerId: "p", modelId: "cand" }], bootstrap: { cluster: "file", samples: 500, seed: 3, interval: "percentile 2.5% to 97.5%" } } as unknown as FimComparisonContract;
  // Equal scores: the paired difference is exactly 0 everywhere.
  const exact = [holes.map((_, index) => index % 2 === 0), holes.map((_, index) => index % 2 === 0)];
  const results = scoreFimComparison({ contract, contractHash: "h", holes, exact, failed: [0, 0], latencyMs: [1, 1], generationsHash: "g", at: 1 });
  assert.equal(results.decision.changed, false);
  assert.match(results.decision.reason, /keep the baseline/u);
});

test("matchFimEvalCells reaches 100% (128/128) where sequential greedy assignment drops below 100%, and fails closed on missing cells", () => {
  const sources = ["corpus-a", "corpus-b"];
  const views = ["block_body", "inner_loop", "single_line", "statement"];
  const modes = ["psm", "spm"];
  const perCell = 8; // 2 * 4 * 2 * 8 = 128 cell slots

  // Construct 128 distinct rows: early rows support both common ("single_line") and scarce ("block_body"),
  // while later rows support only common views. Sequential greedy steals versatile rows for "single_line",
  // starving "block_body" (120/128 = 93.75%), whereas Hopcroft-Karp achieves 128/128 (100%).
  const rows: FimEvalCandidateRow[] = [];
  let seq = 0;
  for (const source of sources) {
    // 16 versatile rows supporting all views (only ones eligible for scarce "block_body")
    for (let i = 0; i < 16; i += 1) {
      rows.push({ id: `${source}-r${String(seq++).padStart(3, "0")}`, source, views: ["block_body", "inner_loop", "single_line", "statement"], modes });
    }
    // 48 rows lacking scarce "block_body" (only common views)
    for (let i = 0; i < 48; i += 1) {
      rows.push({ id: `${source}-r${String(seq++).padStart(3, "0")}`, source, views: ["inner_loop", "single_line", "statement"], modes });
    }
  }

  // Sequential greedy baseline iterating common views first ("inner_loop", "single_line", "statement", "block_body")
  const greedyUsed = new Set<string>();
  let greedyFilled = 0;
  for (const source of sources) {
    for (const view of ["inner_loop", "single_line", "statement", "block_body"]) {
      for (const _mode of modes) {
        for (let slot = 0; slot < perCell; slot += 1) {
          const picked = rows.find((r) => !greedyUsed.has(r.id) && r.source === source && r.views.includes(view));
          if (picked) {
            greedyUsed.add(picked.id);
            greedyFilled += 1;
          }
        }
      }
    }
  }
  assert.ok(greedyFilled < 128, `expected sequential greedy assignment < 128, got ${greedyFilled}`);

  // Deterministic Hopcroft-Karp bipartite matching achieves 128/128 with distinct rows and deterministic ordering
  const first = matchFimEvalCells({ rows, sources, views, modes, perCell });
  const second = matchFimEvalCells({ rows: [...rows].reverse(), sources, views, modes, perCell });
  assert.equal(first.complete, true);
  assert.equal(first.matchedSlots, 128);
  assert.equal(first.totalSlots, 128);
  assert.equal(first.coverage, 1);
  assert.equal(new Set(first.assignments.map((a) => a.rowId)).size, 128, "every cell slot gets a distinct row");
  assert.deepEqual(first.assignments, second.assignments, "matching is deterministic regardless of input row order");

  // Failing closed when a scarce cell genuinely lacks eligible rows
  const missingOneScarce = rows.filter((r) => r.id !== "corpus-a-r000");
  assert.throws(
    () => matchFimEvalCells({ rows: missingOneScarce, sources, views, modes, perCell }),
    (error: unknown) => error instanceof FimComparisonError && /failed closed/u.test(error.message) && /corpus-a, block_body/u.test(error.message),
  );
  const diagnostic = matchFimEvalCells({ rows: missingOneScarce, sources, views, modes, perCell, failClosed: false });
  assert.equal(diagnostic.complete, false);
  assert.equal(diagnostic.matchedSlots, 127);
  assert.ok(diagnostic.unfilledCells.some((cell) => cell.source === "corpus-a" && cell.view === "block_body" && cell.deficit === 1));
});

test("fimComparisonService resolves Engine library metadata so Nonian Scale Engine and _root models are eligible", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-fim-compare-meta-"));
  try {
    const engineProvider = {
      providerId: "orvlet-engine",
      name: "Orvlet Engine",
      apiType: "openai-chat-completions" as const,
      local: true,
      keyless: true,
      privacyFilter: false,
      engine: true,
    };
    const nonianId = "library/550e8400-e29b-41d4-a716-446655440000/editor";
    const rootQwenId = "library/abc/_root";
    const service = createFimComparisonService({
      directory: dir,
      git: { run: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }) } as never,
      listModels: () => [{ providerId: "orvlet-engine", providerName: "Orvlet Engine", modelIds: [nonianId, rootQwenId] }],
      describeProvider: (id) => (id === "orvlet-engine" ? engineProvider : null),
      engineEndpoint: async () => ({ baseUrl: "http://127.0.0.1:41234/v1", token: "tok" }),
      describeEngineModel: async (modelId) => {
        if (modelId === nonianId) return { repository: "Nonian-1.0/editor", path: "/models/Nonian-1.0/editor" };
        if (modelId === rootQwenId) return { repository: null, path: "/models/Qwen2.5-Coder-1.5B" };
        return null;
      },
    });
    const models = await service.listModels();
    assert.equal(models.find((m) => m.modelId === nonianId)?.format, "qwen");
    assert.equal(models.find((m) => m.modelId === rootQwenId)?.format, "qwen");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
