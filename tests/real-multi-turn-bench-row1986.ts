// Real-model multi-turn simulated-user coding eval for row 1986 (specs/multi-turn-eval.md): a real
// local model is both the coding agent and the simulated user; the harness scores every turn with
// the hidden acceptance tests and named regressions.
// Run: ORVLET_REAL_MODEL_ENDPOINT=http://127.0.0.1:<port>/v1 node --import tsx tests/real-multi-turn-bench-row1986.ts [out.json]
import { writeFile } from "node:fs/promises";
import { runMultiTurnBench } from "../apps/orvlet-cli/packages/cli/src/eval-sim-bench.ts";

const endpoint = process.env.ORVLET_REAL_MODEL_ENDPOINT;
if (!endpoint) throw new Error("Set ORVLET_REAL_MODEL_ENDPOINT to an http loopback /v1 URL.");
process.env.ORVLET_MULTI_TURN_BENCH_ENDPOINT = endpoint;
if (process.env.ORVLET_REAL_MODEL_ID) process.env.ORVLET_MULTI_TURN_BENCH_MODEL = process.env.ORVLET_REAL_MODEL_ID;
const report = await runMultiTurnBench();
const text = JSON.stringify(report, null, 2);
console.log(JSON.stringify({ summary: report.summary, model: report.model }));
if (process.argv[2]) await writeFile(process.argv[2], `${text}\n`);
process.exit(0);
