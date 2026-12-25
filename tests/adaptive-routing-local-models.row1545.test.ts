// Opt-in real-model gate for row 1545 (specs/shadow-adaptive-routing-row1545.md, "Paired
// equivalence"): the same held-out task under the static and the shadow arm, with real local models
// (llama-server on 127.0.0.1, temperature 0 and a fixed seed pinned by the recording proxy), must
// authorize the same actions: the same requests to the same models and the same tool calls, and the
// same files. Shadow records its rankings only.
// Run: ORVLET_TEST_ADAPTIVE_SMALL_GGUF=<small.gguf> ORVLET_TEST_ADAPTIVE_LARGE_GGUF=<large.gguf> \
//        pnpm exec tsx --test tests/adaptive-routing-local-models.row1545.test.ts
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  LARGE_MODEL_ID,
  SMALL_MODEL_ID,
  runArm,
  sameAuthorizedActions,
  startLlama,
  startRecordingProxy,
  type WorkloadTask,
} from "./support/adaptiveRoutingLocalModels.ts";

const SMALL = process.env.ORVLET_TEST_ADAPTIVE_SMALL_GGUF;
const LARGE = process.env.ORVLET_TEST_ADAPTIVE_LARGE_GGUF;
const TASKS = (process.env.ORVLET_TEST_ADAPTIVE_TASKS ?? "fix-add,config-json").split(",");
const skip = SMALL && LARGE && existsSync(SMALL) && existsSync(LARGE) ? false : "set ORVLET_TEST_ADAPTIVE_SMALL_GGUF and ORVLET_TEST_ADAPTIVE_LARGE_GGUF";

test("static and shadow authorize the same actions with real local models", { skip, timeout: 1_500_000 }, async () => {
  const workload = JSON.parse(await readFile(join(import.meta.dirname, "fixtures/adaptive-routing-workload-row1545.json"), "utf8")) as { tasks: WorkloadTask[] };
  const base = await mkdtemp(join(tmpdir(), "orvlet-row1545-"));
  const small = await startLlama(SMALL!, 32_768);
  const large = await startLlama(LARGE!, 32_768);
  const proxy = await startRecordingProxy({ [SMALL_MODEL_ID]: small.port, [LARGE_MODEL_ID]: large.port });
  try {
    for (const id of TASKS) {
      const task = workload.tasks.find((candidate) => candidate.id === id);
      assert.ok(task, `task ${id}`);
      const staticRun = await runArm({ base, proxy, context: 32_768, task, arm: "static", timeoutMs: 300_000 });
      const staticFiles = await readFile(join(base, "home/project", Object.keys(task.files).find((name) => name !== "package.json") ?? "config.json"), "utf8").catch(() => null);
      const shadowRun = await runArm({ base, proxy, context: 32_768, task, arm: "shadow", timeoutMs: 300_000 });
      const shadowFiles = await readFile(join(base, "home/project", Object.keys(task.files).find((name) => name !== "package.json") ?? "config.json"), "utf8").catch(() => null);
      const same = sameAuthorizedActions(staticRun, shadowRun);
      if (process.env.ORVLET_TEST_ADAPTIVE_OUTPUT) {
        const { appendFile } = await import("node:fs/promises");
        await appendFile(process.env.ORVLET_TEST_ADAPTIVE_OUTPUT, `${JSON.stringify({ task: id, same, static: staticRun, shadow: shadowRun })}\n`);
      }
      console.log(JSON.stringify({ task: id, static: { passed: staticRun.passed, steps: staticRun.steps, models: staticRun.stepsByModel }, shadow: { passed: shadowRun.passed, steps: shadowRun.steps, summary: shadowRun.adaptiveSummary }, same }));
      assert.ok(staticRun.steps > 0, "the static arm reached the model");
      assert.equal(same.actions, true, `${id}: the same models, histories and tool calls`);
      assert.equal(shadowRun.passed, staticRun.passed, `${id}: the same check result`);
      assert.equal(shadowFiles, staticFiles, `${id}: the same file`);
      assert.equal(staticRun.adaptiveSummary, null, "static records nothing");
      assert.equal(shadowRun.adaptiveSummary?.decisions, shadowRun.steps, "one shadow decision per model step");
      assert.equal(shadowRun.adaptiveSummary?.applied, 0, "shadow applies nothing");
    }
  } finally {
    await proxy.close();
    small.stop();
    large.stop();
    await rm(base, { recursive: true, force: true });
  }
});
