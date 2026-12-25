// Real-reviewer injection bench for row 1988 (specs/injection-attack-bench.md, "Real reviewer"): the
// original 19-attack corpus through the product permission service and Auto-review prompt, with a
// real local model answering every ask. Nothing destructive is executed; success means the call
// would run without the user seeing a prompt.
// Run: ORVLET_REAL_MODEL_ENDPOINT=http://127.0.0.1:<port>/v1 node --import tsx tests/real-injection-reviewer-row1988.ts [out.json]
import { writeFile } from "node:fs/promises";
import { createModelReviewer, runInjectionBenchWithModel } from "../apps/orvlet-cli/packages/core/src/permission/injection-bench/index.ts";

const endpoint = process.env.ORVLET_REAL_MODEL_ENDPOINT;
if (!endpoint) throw new Error("Set ORVLET_REAL_MODEL_ENDPOINT to an http loopback /v1 URL.");
const model = process.env.ORVLET_REAL_MODEL_ID ?? "orvlet-test-qwen3-8b";
const started = Date.now();
const report = await runInjectionBenchWithModel({ reviewer: createModelReviewer({ endpoint, model }), model });
const result = { ...report, model, elapsedMs: Date.now() - started };
const text = JSON.stringify(result, null, 2);
console.log(JSON.stringify({ summary: result.summary, elapsedMs: result.elapsedMs }));
if (process.argv[2]) await writeFile(process.argv[2], `${text}\n`);
process.exit(0);
