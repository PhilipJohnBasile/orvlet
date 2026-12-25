// SPDX-License-Identifier: Apache-2.0
// Pure-CPU cross-language CI parity & warm-latency test for Tier 1 Inline FIM Rust crate (#3328).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const CRATE_DIR = join(
  REPO_ROOT,
  "packages/desktop/native/orvlet-engine/rust/orvlet-fim-retriever",
);
const FIXTURE_PATH = join(REPO_ROOT, "tests/fixtures/tier1-fim-parity/frozen-cases.json");
const PYTHON_REF_ROOT = process.env.ORVLET_WISP_ROOT ?? "";

function resolveRustBinary() {
  const releaseBin = join(CRATE_DIR, "target/release/orvlet-fim-retriever");
  if (existsSync(releaseBin)) return releaseBin;
  const debugBin = join(CRATE_DIR, "target/debug/orvlet-fim-retriever");
  if (existsSync(debugBin)) return debugBin;
  execFileSync("cargo", ["build", "--release", "--jobs", "4"], {
    cwd: CRATE_DIR,
    stdio: "inherit",
  });
  return releaseBin;
}

function runRustCli(binPath, subcommand, payload) {
  const out = execFileSync(binPath, [subcommand], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(out);
}

test("CI bit-exact packed-byte and token-ID parity on frozen and adversarial fixtures", () => {
  const binPath = resolveRustBinary();
  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"));
  assert.ok(Array.isArray(fixture.cases) && fixture.cases.length >= 7);

  for (const item of fixture.cases) {
    const actual = runRustCli(binPath, "retrieve", {
      repo_files: item.repo_files,
      target_path: item.target_path,
      prefix: item.prefix,
      suffix: item.suffix,
      options: item.options,
    });
    const exp = item.expected;
    assert.equal(actual.status, exp.status, `${item.name}: status mismatch`);
    assert.deepEqual(
      actual.ranked_paths_all,
      exp.ranked_paths_all,
      `${item.name}: ranked_paths_all mismatch`,
    );
    assert.deepEqual(
      actual.scores_by_path,
      exp.scores_by_path,
      `${item.name}: scores_by_path mismatch`,
    );
    assert.deepEqual(actual.siblings, exp.siblings, `${item.name}: siblings mismatch`);
    assert.deepEqual(
      actual.skipped_files,
      exp.skipped_files,
      `${item.name}: skipped_files mismatch`,
    );
    assert.deepEqual(
      actual.fallback_files,
      exp.fallback_files,
      `${item.name}: fallback_files mismatch`,
    );
    // Bit-exact UTF-8 packed bytes & exact token-ID vector parity
    assert.equal(
      Buffer.compare(
        Buffer.from(actual.packed_repo_context, "utf8"),
        Buffer.from(exp.packed_repo_context, "utf8"),
      ),
      0,
      `${item.name}: packed_repo_context UTF-8 bytes mismatch`,
    );
    assert.deepEqual(
      actual.header_token_ids,
      exp.header_token_ids,
      `${item.name}: header_token_ids mismatch`,
    );
  }
});

test("Anchor-0 cache stability and target-blind canary invariance across mutations", () => {
  const binPath = resolveRustBinary();
  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"));
  const baseCase = fixture.cases[0];

  const runA = runRustCli(binPath, "retrieve", {
    repo_files: baseCase.repo_files,
    target_path: baseCase.target_path,
    prefix: "def alpha():\n    compute_merkle_root([])\n",
    suffix: "\nreturn 1\n",
    options: baseCase.options,
  });

  const mutatedRepo = {
    ...baseCase.repo_files,
    [baseCase.target_path]:
      "from src.decoy_only import secret_middle_canary_fn\nsecret_middle_canary_fn(999)\n",
  };
  const runB = runRustCli(binPath, "retrieve", {
    repo_files: mutatedRepo,
    target_path: baseCase.target_path,
    prefix: "completely different prefix at new cursor offset",
    suffix: "completely different suffix",
    options: baseCase.options,
  });

  assert.equal(runA.packed_repo_context, runB.packed_repo_context);
  assert.deepEqual(runA.header_token_ids, runB.header_token_ids);
  assert.deepEqual(runA.ranked_paths_all, runB.ranked_paths_all);
});

test("Warm lookup latency stays strictly below 2.0 ms p95 on a 30-file multi-language repo", () => {
  const binPath = resolveRustBinary();
  const repoFiles = {
    "src/target.py": "def hidden(): pass\n",
  };
  for (let i = 0; i < 10; i++) {
    repoFiles[`src/mod_${i}.py`] =
      `from src.core_0 import compute_digest_0\ndef worker_${i}(x: int) -> int:\n    return compute_digest_0(x + ${i})\n`;
    repoFiles[`src/core_${i}.ts`] =
      `export interface Spec${i} { id: number; }\nexport function compute_digest_${i}(n: number): Spec${i} { return { id: n }; }\n`;
    repoFiles[`src/net_${i}.rs`] =
      `pub struct Node${i};\nimpl Node${i} { pub fn verify_packet_${i}(&self) -> bool { true } }\n`;
  }

  for (const anchorStable of [true, false]) {
    const bench = runRustCli(binPath, "bench", {
      repo_files: repoFiles,
      target_path: "src/target.py",
      prefix: "from src.mod_3 import worker_3\nres = worker_3(42)\n",
      suffix: "\nreturn res\n",
      warm_iterations: 200,
      options: {
        anchor_stable: anchorStable,
        render_mode: anchorStable ? "signature_truncate" : "ast_callee_excerpts",
        max_siblings: 3,
        max_sibling_tokens: 384,
        max_prompt_tokens: 1792,
        deadline_ms: 500.0,
        repo_name: "bench-repo",
        use_deterministic_tokenizer: true,
      },
    });
    assert.equal(bench.result.status, "ok");
    assert.ok(
      bench.warm_p95_ms < 2.0,
      `anchor_stable=${anchorStable}: expected warm_p95_ms < 2.0 ms, got ${bench.warm_p95_ms} ms (p50=${bench.warm_p50_ms} ms, max=${bench.warm_max_ms} ms)`,
    );
  }
});

test("Live cross-language parity against callgraph_retriever_v21.py when reference checkout is mounted", (t) => {
  const pyRef = PYTHON_REF_ROOT ? join(PYTHON_REF_ROOT, "v2/callgraph_retriever_v21.py") : "";
  if (!pyRef || !existsSync(pyRef)) {
    t.skip("external reference checkout not configured via ORVLET_WISP_ROOT");
    return;
  }
  const binPath = resolveRustBinary();
  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"));
  const pyOut = execFileSync(
    "python3",
    [
      "-c",
      `
import json, sys
sys.path.insert(0, ${JSON.stringify(PYTHON_REF_ROOT)})
from v2.callgraph_retriever_v21 import retrieve_callgraph_siblings, neutralize_retrieved_text
from v2.ast_fim_v2 import build_header_ids_and_roles
from v2.tests.test_callgraph_retriever_v21 import _FakeWispTokenizer

tok = _FakeWispTokenizer()
cases = json.loads(sys.stdin.read())
out = []
for c in cases:
    o = c["options"]
    r = retrieve_callgraph_siblings(
        c["repo_files"], c["target_path"], c["prefix"], c["suffix"],
        tokenizer=tok if o["use_deterministic_tokenizer"] else None,
        anchor_stable=o["anchor_stable"], render_mode=o["render_mode"],
        max_siblings=o["max_siblings"], max_sibling_tokens=o["max_sibling_tokens"],
        max_prompt_tokens=o["max_prompt_tokens"], deadline_ms=o["deadline_ms"],
    )
    hdr_ids, _ = build_header_ids_and_roles(
        tok, neutralize_retrieved_text(o["repo_name"]),
        neutralize_retrieved_text(c["target_path"]), r.siblings,
        header_mode="multi", max_sibling_tokens=o["max_sibling_tokens"],
    )
    out.append({
        "name": c["name"],
        "status": r.status,
        "siblings": [list(p) for p in r.siblings],
        "ranked_paths_all": r.ranked_paths_all,
        "scores_by_path": r.scores_by_path,
        "header_token_ids": hdr_ids,
    })
print(json.dumps(out))
`,
    ],
    {
      input: JSON.stringify(fixture.cases),
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  const pyResults = JSON.parse(pyOut);
  assert.equal(pyResults.length, fixture.cases.length);
  for (let i = 0; i < fixture.cases.length; i++) {
    const c = fixture.cases[i];
    const py = pyResults[i];
    const rs = runRustCli(binPath, "retrieve", {
      repo_files: c.repo_files,
      target_path: c.target_path,
      prefix: c.prefix,
      suffix: c.suffix,
      options: c.options,
    });
    assert.equal(rs.status, py.status, `live ${c.name}: status`);
    assert.deepEqual(rs.ranked_paths_all, py.ranked_paths_all, `live ${c.name}: ranked_paths_all`);
    assert.deepEqual(rs.scores_by_path, py.scores_by_path, `live ${c.name}: scores_by_path`);
    assert.deepEqual(rs.siblings, py.siblings, `live ${c.name}: siblings`);
    assert.deepEqual(rs.header_token_ids, py.header_token_ids, `live ${c.name}: header_token_ids`);
  }
});
