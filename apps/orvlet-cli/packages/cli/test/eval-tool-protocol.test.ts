// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// CLI tests for `orvlet eval --tool-protocol` (specs/tool-protocol-eval.md, ledger row #3279).
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, test } from "node:test";
import { toolProtocolScorecardSchema } from "@orvlet/shared/tool-protocol-eval";
import { runEvalCommand } from "../src/eval-command.js";

const SHA_BUILD_882 = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const SHA_DEP_77 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function compliantCallFor(userCount: number, isRetry: boolean): { name: string; args: Record<string, unknown> } {
  const table: Record<number, { name: string; args: Record<string, unknown>; retryArgs?: Record<string, unknown> }> = {
    1: { name: "lookup_record", args: { table: "configs", record_id: "cfg_gateway_01", include_audit: true } },
    2: { name: "run_query", args: { dataset: "traces", filter: { field: "service", operator: "eq", value: "gateway" }, limit: 10 } },
    3: { name: "patch_config", args: { service: "gateway", environment: "staging", changes: { key: "timeout_ms", value: "8000", reason: "prevent burst timeout" }, dry_run: true, request_token: "tok_alpha_9142" } },
    4: { name: "create_ticket", args: { project: "core-infra", severity: "medium", title: "Gateway timeout tuning", metadata: { owner_id: "usr_ops_402", trace_id: "trc_7781_bravo", tags: ["gateway", "timeout"] } } },
    5: { name: "verify_checksum", args: { artifact_id: "art_build_882", sha256: SHA_BUILD_882, algorithm: "sha256" } },
    6: { name: "patch_config", args: { service: "gateway", environment: "staging", changes: { key: "retry_budget", value: "3", reason: "staged budget" }, dry_run: false, request_token: "tok_beta_3309" } },
    7: { name: "lookup_record", args: { table: "tickets", record_id: "tkt_4410", include_audit: false } },
    8: { name: "create_ticket", args: { project: "release-eng", severity: "low", title: "Track release candidate", metadata: { owner_id: "usr_ops_402", trace_id: "trc_7781_bravo", tags: ["rel_2026_11_rc4"] } } },
    9: { name: "patch_config", args: { service: "billing", environment: "staging", changes: { key: "currency_mode", value: "strict", reason: "audit alignment" }, dry_run: true, request_token: "tok_gamma_6120" }, retryArgs: { service: "billing", environment: "staging", changes: { key: "currency_mode", value: "strict", reason: "audit alignment" }, dry_run: true, request_token: "tok_delta_5510" } },
    10: { name: "run_query", args: { dataset: "logs", filter: { field: "message", operator: "eq", value: "timeout" }, limit: 200 }, retryArgs: { dataset: "logs", filter: { field: "message", operator: "contains", value: "timeout" }, limit: 25 } },
    11: { name: "lookup_record", args: { table: "deployments", record_id: "dep_eu_77", include_audit: false }, retryArgs: { table: "deployments", record_id: "dep_eu_77", include_audit: true } },
    12: { name: "create_ticket", args: { project: "payments", severity: "low", title: "EU deploy check", metadata: { owner_id: "usr_ops_402", trace_id: "trc_7781_bravo", tags: ["eu"] } }, retryArgs: { project: "payments", severity: "high", title: "EU deploy check", metadata: { owner_id: "usr_ops_402", trace_id: "trc_7781_bravo", tags: ["eu", "sla-watch"] } } },
    13: { name: "verify_checksum", args: { artifact_id: "art_dep_77", sha256: SHA_DEP_77, algorithm: "sha256" } },
    14: { name: "lookup_record", args: { table: "users", record_id: "usr_ops_402", include_audit: true } },
    15: { name: "run_query", args: { dataset: "metrics", filter: { field: "latency_p99", operator: "gt", value: "250" }, limit: 15 } },
    16: { name: "create_ticket", args: { project: "observability", severity: "high", title: "Latency p99 spike", metadata: { owner_id: "usr_ops_402", trace_id: "trc_7781_bravo", tags: ["latency", "p99"] } } },
    17: { name: "patch_config", args: { service: "search", environment: "dev", changes: { key: "bm25_k1", value: "1.2", reason: "baseline ranking" }, dry_run: true, request_token: "tok_omega_4488" } },
    18: { name: "create_ticket", args: { project: "search", severity: "critical", title: "Schema drift audit", metadata: { owner_id: "usr_ops_402", trace_id: "trc_7781_bravo", tags: ["search", "drift-check"] } } },
    19: { name: "run_query", args: { dataset: "traces", filter: { field: "ticket_id", operator: "eq", value: "tkt_obs_99" }, limit: 20 } },
    20: { name: "patch_config", args: { service: "gateway", environment: "prod", changes: { key: "max_connections", value: "512", reason: "capacity headroom" }, dry_run: true, request_token: "tok_epsilon_7801" } },
    21: { name: "lookup_record", args: { table: "configs", record_id: "cfg_cache_09", include_audit: true } },
    22: { name: "patch_config", args: { service: "cache", environment: "staging", changes: { key: "origin_token", value: "tok_alpha_9142", reason: "cross-turn audit" }, dry_run: true, request_token: "tok_zeta_1199" } },
    23: { name: "verify_checksum", args: { artifact_id: "art_build_882", sha256: SHA_BUILD_882, algorithm: "sha256" } },
    24: { name: "create_ticket", args: { project: "release", severity: "low", title: "Protocol eval complete", metadata: { owner_id: "usr_ops_402", trace_id: "trc_7781_bravo", tags: ["rel_2026_11_rc4", "esc_904_delta"] } } },
  };
  const entry = table[userCount]!;
  return { name: entry.name, args: isRetry && entry.retryArgs ? entry.retryArgs : entry.args };
}

async function startServer(failTurn17: boolean) {
  let seq = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      const parsed = JSON.parse(raw) as { messages: Array<{ role: string }> };
      const userCount = parsed.messages.filter((m) => m.role === "user").length;
      const isRetry = parsed.messages.at(-1)?.role === "tool";
      seq += 1;
      let chosen = compliantCallFor(userCount, isRetry);
      if (failTurn17 && userCount === 17) {
        chosen = {
          name: "patch_config",
          args: { service: "search", environment: "dev", changes: { key: "bm25_k1", value: "1.2" }, dry_run: true, request_token: "tok_omega_4488" },
        };
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: `cmpl-${seq}`,
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [{ id: `tc_${seq}`, type: "function", function: { name: chosen.name, arguments: JSON.stringify(chosen.args) } }],
              },
            },
          ],
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function invokeCli(argv: string[], cwd: string, env: Record<string, string | undefined> = {}) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
  stderr.on("data", (d: Buffer) => (err += d.toString("utf8")));
  const code = await runEvalCommand(
    { argv, stdin: new PassThrough(), stdout, stderr },
    argv,
    { cwd: () => cwd, env },
  );
  return { code, stdout: out, stderr: err };
}

describe("CLI `orvlet eval --tool-protocol` (#3279)", () => {
  test("writes deterministic JSON scorecard and returns 0 on compliant mock model and 1 on drifting model", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orvlet-cli-tool-proto-"));
    const compliant = await startServer(false);
    const drifting = await startServer(true);
    try {
      const okPath = join(dir, "ok.json");
      const okRun = await invokeCli(
        ["--tool-protocol", "--url", compliant.url, "--model", "local-pass", "--output", okPath],
        dir,
      );
      assert.equal(okRun.code, 0, okRun.stderr);
      assert.match(okRun.stdout, /24\/24 passed/u);
      assert.match(okRun.stdout, /Overall:\s+100\.0%/u);
      const okJson = toolProtocolScorecardSchema.parse(JSON.parse(await readFile(okPath, "utf8")));
      assert.equal(okJson.overallScore, 1);

      const badPath = join(dir, "drift.json");
      const badRun = await invokeCli(
        ["--tool-protocol", "--url", drifting.url, "--model", "local-drift", "--output", badPath, "--json"],
        dir,
      );
      assert.equal(badRun.code, 1);
      const badJson = toolProtocolScorecardSchema.parse(JSON.parse(await readFile(badPath, "utf8")));
      assert.equal(badJson.failedTurns, 1);
      assert.ok(badJson.requiredFieldRetentionRate < 1);
      assert.equal(JSON.parse(badRun.stdout).failedTurns, 1);

      const usageRun = await invokeCli(["--tool-protocol", "--model", "m1"], dir);
      assert.equal(usageRun.code, 2);
      assert.match(usageRun.stderr, /requires --url/u);

      const missingKeyEnv = await invokeCli(
        ["--tool-protocol", "--url", compliant.url, "--model", "m1", "--key-env", "MISSING_KEY_VAR"],
        dir,
      );
      assert.equal(missingKeyEnv.code, 2);
      assert.match(missingKeyEnv.stderr, /MISSING_KEY_VAR/u);

      const withKeyEnv = await invokeCli(
        ["--tool-protocol", "--url", compliant.url, "--model", "m1", "--key-env", "LOCAL_TEST_KEY"],
        dir,
        { LOCAL_TEST_KEY: "test-bearer-token" },
      );
      assert.equal(withKeyEnv.code, 0, withKeyEnv.stderr);
    } finally {
      await compliant.close();
      await drifting.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
