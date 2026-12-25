// Real-weight tool-profile comparison for row 1983 (specs/harness-tool-profile-row1983.md "Measured
// comparison"): the fixed four-task coding set under bash-only and coding-agent tool profiles, with
// success and token cost per profile, then the measured winner.
// Run: ORVLET_REAL_MODEL_ENDPOINT=http://127.0.0.1:<port>/v1 node --import tsx tests/real-tool-profile-bench-row1983.ts [out.json]
import { writeFile } from "node:fs/promises";
import { runToolProfileBench } from "../apps/orvlet-cli/packages/cli/src/eval-profile-bench/runner.ts";

const endpoint = process.env.ORVLET_REAL_MODEL_ENDPOINT;
if (!endpoint) throw new Error("Set ORVLET_REAL_MODEL_ENDPOINT to an http loopback /v1 URL.");
const model = process.env.ORVLET_REAL_MODEL_ID ?? "orvlet-test-qwen3-8b";
const report = await runToolProfileBench({ endpoint, model });
const text = JSON.stringify(report, null, 2);
console.log(JSON.stringify({ chosen: report.chosen, toolProfiles: report.toolProfiles.map((cell) => ({ profile: cell.profile, passed: `${cell.passed}/${cell.tasks}`, schemaTokens: cell.schemaTokens, promptTokens: cell.promptTokens, completionTokens: cell.completionTokens, toolCalls: cell.toolCalls, elapsedMs: cell.elapsedMs })) }));
if (process.argv[2]) await writeFile(process.argv[2], `${text}\n`);
process.exit(0);
