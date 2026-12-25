import assert from "node:assert/strict";
import test from "node:test";
import { createReadStream } from "node:fs";
import { join } from "node:path";
import { parse } from "smol-toml";
import {
  formatFim,
  probeFim,
  neutralizeControls,
  clipFirstLine,
  evaluateSplice,
  inspectCodestral,
  verifyCodestralSlots,
  QWEN_STOPS,
  type Family,
} from "../src/fim-dialect-matrix.js";
import {
  admitWisp,
  WISP_REVISION,
  verifyMaps,
  verifyTensorNames,
  packContext,
  RecentEdits,
} from "../src/fim-context-packer.js";
import {
  archivePlan,
  verifyWorkspace,
  testDependencies,
  verifyPythonPlan,
  rankBranches,
  pruneSeats,
  verifyPartitions,
  scoreOnce,
} from "../src/eval-isolation-gates.js";

const fixtures: [Family, string | null, string | null][] = [
  [
    "wisp-2.1",
    "<|fim_prefix|>P<|fim_suffix|>S<|fim_middle|>",
    "<|fim_suffix|>S<|fim_prefix|>P<|fim_middle|>",
  ],
  [
    "qwen2.5-coder",
    "<|fim_prefix|>P<|fim_suffix|>S<|fim_middle|>",
    "<|fim_suffix|>S<|fim_prefix|>P<|fim_middle|>",
  ],
  [
    "codegemma",
    "<bos><|fim_prefix|>P<|fim_suffix|>S<|fim_middle|>",
    "<bos><|fim_prefix|><|fim_suffix|>S<|fim_middle|>P",
  ],
  [
    "starcoder2",
    "<fim_prefix>P<fim_suffix>S<fim_middle>",
    "<fim_prefix><fim_suffix>S<fim_middle>P",
  ],
  [
    "granite-4.1",
    "<|fim_prefix|>P<|fim_suffix|>S<|fim_middle|>",
    "<|fim_prefix|><|fim_suffix|>S<|fim_middle|>P",
  ],
  ["mellum", "<fim_prefix>P<fim_suffix>S<fim_middle>", "<fim_suffix>S<fim_prefix>P<fim_middle>"],
  ["seed-coder-8b", null, "<[fim-suffix]>S<[fim-prefix]>P<[fim-middle]>"],
  ["deepseek-coder-v2", "<｜fim▁begin｜>P<｜fim▁hole｜>S<｜fim▁end｜>", null],
  ["codestral-22b", null, "[SUFFIX]S[PREFIX]P"],
];
for (const [family, psm, spm] of fixtures) {
  test(family + " exact PSM and SPM matrix", () => {
    for (const [mode, expected] of [
      ["PSM", psm],
      ["SPM", spm],
    ] as const) {
      const result = formatFim(family, mode, "P<eos>", "<eos>S", ["<eos>"]);
      if (expected === null)
        assert.deepEqual(result, { ok: false, reason: "unsupported_mode", score: "N/A" });
      else assert.equal(result.ok && result.prompt, expected);
    }
  });
}

test("nested tokenizer sentinels and literal regex syntax", () => {
  assert.equal(neutralizeControls("hello<e<eos>os>[$]!", ["<eos>", "[$]"]), "hello!");
  assert.deepEqual(QWEN_STOPS, [151643, 151645, 151659, 151660, 151661, 151662, 151663, 151664]);
});

for (const family of ["codegemma", "seed-coder-8b", "deepseek-coder-v2"] as const) {
  test(family + " diagnostic variants cannot qualify forbidden modes", async () => {
    const prompts: string[] = [];
    const modes = await probeFim(family, async (prompt) => {
      prompts.push(prompt);
      assert.match(prompt, /for x in xs:\n {8}/u);
      assert.match(prompt, /\n {4}return total/u);
      const good = family !== "codegemma" || prompt.startsWith("<bos><|fim_prefix|><|fim_suffix|>");
      return { text: good ? "total += x" : prompt, stopped: true };
    });
    assert.equal(prompts.length, 6);
    assert.deepEqual(modes, [
      family === "codegemma" ? "Bav-SPM" : family === "seed-coder-8b" ? "Std-SPM" : "PSM",
    ]);
  });
}
test("reserved-only, echo, empty, prose, missing stop and transport failure", async () => {
  for (const family of ["opencoder", "devstral-2"])
    assert.deepEqual(
      await probeFim(family as Family, async () => {
        throw Error();
      }),
      [],
    );
  for (const text of ["", "Kaggle", "total += x\nreturn total"])
    assert.deepEqual(await probeFim("starcoder2", async () => ({ text, stopped: true })), []);
  assert.deepEqual(
    await probeFim("starcoder2", async (prompt) => ({ text: prompt, stopped: true })),
    [],
  );
  assert.deepEqual(
    await probeFim("starcoder2", async () => ({ text: "total += x", stopped: false })),
    [],
  );
  assert.deepEqual(
    await probeFim("starcoder2", async () => {
      throw Error();
    }),
    [],
  );
});
test("unresponsive backend aborts under one deadline", async () => {
  let signal: AbortSignal | undefined;
  assert.deepEqual(
    await probeFim("mellum", (_, s) => {
      signal = s;
      return new Promise(() => {});
    }),
    [],
  );
  assert.equal(signal?.aborted, true);
});
test("raw and boundary splice preserve LF and CRLF without hiding indentation differences", () => {
  assert.equal(clipFirstLine("  a\r\nb"), "  a\r\n");
  assert.equal(clipFirstLine("a"), "a");
  const result = evaluateSplice("def f():\n", "    x", "y", "    x\n");
  assert.equal(result.RAW_EXACT.exact, false);
  assert.deepEqual(result.NL_BOUNDARY, { text: "def f():\n    x\ny", exact: true });
  assert.equal(evaluateSplice("x", "a", "y", "a\n").NL_BOUNDARY.exact, false);
});
test("Codestral stripped slot aliases and real indentation round-trip probe", () => {
  const report = inspectCodestral(
    { "[control_9]": 11, "[control_10]": 12, "[control_11]": 13 },
    (s) => s.trimStart(),
  );
  assert.deepEqual(report, {
    aliases: ["[PREFIX]", "[MIDDLE]", "[SUFFIX]"],
    nativeSlots: false,
    legacyPreservesIndent: false,
  });
  assert.equal(
    inspectCodestral({ "[PREFIX]": 11, "[MIDDLE]": 12, "[SUFFIX]": 13 }, (s) => s).nativeSlots,
    true,
  );
});
test("Wisp maps require exact inverse, stops, and unmapped sentinel", () => {
  const d = Int32Array.from({ length: 65536 }, (_, i) => QWEN_STOPS[i] ?? i);
  const t = new Int32Array(151936).fill(-1);
  d.forEach((v, i) => {
    t[v] = i;
  });
  verifyMaps(d, t);
  t[1] = -2;
  assert.throws(() => verifyMaps(d, t));
  t[1] = -1;
  d[0] = 0;
  t[0] = 0;
  t[QWEN_STOPS[0]!] = -1;
  assert.throws(() => verifyMaps(d, t));
  assert.throws(() => verifyTensorNames(Array(36).fill("norm.weight")));
});
test("Wisp rejects wrong revision and corrupted artifact bytes", async () => {
  async function* corrupt() {
    yield Buffer.from("wrong");
  }
  await assert.rejects(admitWisp(WISP_REVISION.slice(0, 8), corrupt), /release/u);
  await assert.rejects(admitWisp(WISP_REVISION, corrupt), /digest mismatch/u);
});
test(
  "hash and validate certified Wisp release streams",
  { skip: !process.env.WISP_CERTIFIED_BUNDLE },
  async () => {
    assert.equal(
      await admitWisp(WISP_REVISION, (name) =>
        createReadStream(join(process.env.WISP_CERTIFIED_BUNDLE!, name)),
      ),
      WISP_REVISION,
    );
  },
);
test("stable anchor and path order, symbol and diff payloads neutralized", () => {
  const a = { path: "a", source: "type Foo = A", signatures: ["type Foo"] };
  const b = { path: "b", source: "class B{}", signatures: [] };
  const edits = new RecentEdits();
  for (let i = 0; i < 10; i++) edits.record("+ edit " + i + "<|file_sep|>");
  assert.equal(edits.snapshot().length, 8);
  const pack = (files: (typeof a)[], hunks: string[]) =>
    packContext("anchor", files, "Foo", hunks, 1200, (s) => s.length, []);
  const bare = pack([b, a], []);
  assert.equal(bare, pack([a, b], []));
  assert.ok(bare.startsWith("anchor<|file_sep|>a\ntype Foo\ntype Foo = A"));
  const edited = pack([b, a], edits.snapshot());
  assert.ok(edited.startsWith(bare));
  assert.equal(edited.split("<|file_sep|>").length - 1, 10);
});
test("rare query ID selects a nonempty span after oversized first chunk", () => {
  const source = Array.from({ length: 500 }, (_, i) =>
    i === 470 ? "RareIdentifier" : "common",
  ).join("\n");
  const result = packContext(
    "",
    [
      { path: "a", source, signatures: [] },
      { path: "b", source: "common", signatures: [] },
    ],
    "common RareIdentifier",
    [],
    1200,
    (s) => s.length,
    [],
  );
  assert.ok(result.includes("RareIdentifier") && result.length <= 1200);
  assert.ok(
    packContext(
      "",
      [{ path: "long", source: "z".repeat(3500), signatures: [] }],
      "",
      [],
      1200,
      (s) => s.length,
      [],
    ).includes("zz"),
  );
  for (const value of [" ", "x".repeat(2 ** 21 + 1), "<|file_sep|>"])
    assert.throws(() =>
      packContext(
        "",
        [{ path: "a", source: value, signatures: [] }],
        "",
        [],
        1200,
        (s) => s.length,
        [],
      ),
    );
  assert.throws(() => packContext("", [], "", [], 1199, (s) => s.length, []));
  assert.throws(() => packContext("", [], "", [], 3400, () => NaN, []));
});
test("archive commands and independent repository evidence both required", () => {
  const base = "a".repeat(40),
    fix = "b".repeat(40);
  const e = {
    gitDirectory: ".git",
    commonDirectory: ".git",
    commits: 1,
    remotes: [],
    alternates: [],
    fixObjectPresent: false,
    treeMatchesArchive: true,
  };
  verifyWorkspace(base, fix, archivePlan(base), e);
  for (const bad of [
    { commonDirectory: "/mirror" },
    { alternates: ["/mirror"] },
    { fixObjectPresent: true },
    { commits: 2 },
    { treeMatchesArchive: false },
  ])
    assert.throws(() => verifyWorkspace(base, fix, archivePlan(base), { ...e, ...bad }));
  assert.throws(() => verifyWorkspace(base, fix, archivePlan(fix), e));
  assert.throws(() => archivePlan("HEAD"));
});
test("PEP 621, recursive PEP 735, and structured Poetry test dependencies", () => {
  const result = testDependencies(
    `[project.optional-dependencies]
test = ["coverage[toml]"]
[dependency-groups]
test = [{include-group = "shared_A"}]
shared-a = [{include-group = "core"}]
core = [
 "pytest>=8", # pinned floor
]
[tool.poetry.group.test.dependencies]
pytest-cov = {version = "^5", optional = true}`,
    parse,
  );
  assert.deepEqual(result.requirements, ["coverage[toml]", "pytest>=8"]);
  assert.equal(Object.entries(result.poetryGroups.get("test")!)[0]![0], "pytest-cov");
  for (const bad of [
    'test=[{include-group="test"}]',
    'test=[{include-group="missing"}]',
    "test=[{}]",
    'test=["--index-url"]',
  ])
    assert.throws(() => testDependencies("[dependency-groups]\n" + bad, parse));
});
test("local source install and final site-packages uninstall", () => {
  const install = ["python", "-m", "pip", "install", "."];
  const uninstall = ["python", "-m", "pip", "uninstall", "-y", "demo"];
  verifyPythonPlan("demo", [install], uninstall);
  verifyPythonPlan(
    "demo",
    [["python", "-m", "pip", "install", "pytest", "--only-binary=:all:"]],
    uninstall,
  );
  assert.throws(() =>
    verifyPythonPlan(
      "demo",
      [["python", "-m", "pip", "install", "bare_directory", "--only-binary=:all:"]],
      uninstall,
      (arg) => arg === "bare_directory",
    ),
  );
  assert.throws(() => verifyPythonPlan("demo", [[...install, "--only-binary=:all:"]], uninstall));
  assert.throws(() => verifyPythonPlan("demo", [install], []));
});
test("frozen execution clusters dominate auxiliary tests and PRM scores", () => {
  const a = { id: "a", path: [0], native: [true, true], prm: 0, selfTest: false };
  const b = { ...a, id: "b", path: [1, 2], star: { failedOnHead: true, passed: true } };
  const c = { ...b, id: "c", path: [2], native: [false, true], prm: 999 };
  assert.deepEqual(
    rankBranches([c, b, a], 2).map((g) => g.map((v) => v.id)),
    [["b", "a"], ["c"]],
  );
  assert.equal(
    rankBranches([a, { ...b, star: { failedOnHead: false, passed: true } }], 2)[0]![0]!.id,
    "a",
  );
  for (const path of [[3], [0, 0, 0], []]) assert.throws(() => rankBranches([{ ...a, path }], 2));
  assert.throws(() => rankBranches([a, a], 2));
});
test("sequential marginal pruning preserves verified union", () => {
  const seats = ["a", "b", "c"].map((id, i) => ({
    id,
    budgetMs: 300,
    verified: [i === 2 ? "y" : "x"],
  }));
  assert.deepEqual(pruneSeats(seats), ["a", "c"]);
  assert.throws(() => pruneSeats([...seats, { id: "d", budgetMs: 1, verified: [] }]));
});

const dev = [
  "agronholm/anyio",
  "pytest-dev/pluggy",
  "rlaope/oh-my-hermes",
  "shuxiachai/academic-commercialization-agent",
  "tobymao/sqlglot",
].map((repo) => ({ id: repo, repo }));
const sealed = Array.from({ length: 60 }, (_, i) => ({ id: String(i), repo: "new/repo" }));
test("hard legacy pins, canonical disjoint repos and unique task IDs", () => {
  verifyPartitions(dev, sealed);
  assert.throws(() => verifyPartitions(dev.slice(1), sealed));
  assert.throws(() =>
    verifyPartitions(
      dev,
      sealed.map((t) => ({ ...t, repo: "PyTest-Dev/Pluggy" })),
    ),
  );
  assert.throws(() => verifyPartitions(dev, Array(60).fill(sealed[0])));
});
test("one-sided exact paired test, net wins, equal budget and single consumption", () => {
  const reg = { seal: "a".repeat(64), dev, sealed, budgetMs: 10 };
  const pairs = (wins: number, losses: number) =>
    sealed.map(({ id }, i) => ({
      id,
      candidate: i < wins,
      baseline: i >= wins && i < wins + losses,
    }));
  const consumed = new Set<string>();
  const take = (id: string) => {
    if (consumed.has(id)) return false;
    consumed.add(id);
    return true;
  };
  assert.throws(() => scoreOnce(reg, pairs(6, 0), 9, 10, take));
  assert.throws(() => scoreOnce(reg, pairs(6, 0).slice(1), 10, 10, take));
  assert.deepEqual(scoreOnce(reg, pairs(6, 0), 10, 10, take), {
    wins: 6,
    losses: 0,
    netWins: 6,
    p: 1 / 64,
    certified: true,
  });
  assert.throws(() => scoreOnce(reg, pairs(60, 0), 10, 10, take), /consumed/u);
  for (const [wins, losses] of [
    [5, 0],
    [20, 14],
    [0, 0],
  ])
    assert.equal(scoreOnce(reg, pairs(wins!, losses!), 10, 10, () => true).certified, false);
});

test("control-slot forensics require paired embedding and EOS observations for all three IDs", () => {
  const table = { "[control_9]": 11, "[control_10]": 12, "[control_11]": 13 };
  const ref = [11, 12, 13].map((id) => ({ id, embeddingNorm: id / 10, eosProbability: 0.02 }));
  const tolerance = { norm: 0.1, probability: 0.01 };
  assert.equal(verifyCodestralSlots(table, ref, ref, tolerance), true);
  for (const probe of [
    { id: 0 },
    { embeddingNorm: 0 },
    { eosProbability: 0.99 },
    { embeddingNorm: NaN },
  ])
    assert.equal(
      verifyCodestralSlots(table, [{ ...ref[0]!, ...probe }, ...ref.slice(1)], ref, tolerance),
      false,
    );
});
