// Row 2923: a licence-gated speech model is downloaded from its ORIGINAL repository with the user's own token; a 401 or 403 from
// Hugging Face (a test double here) becomes the "Needs licence on Hugging Face" state and nothing else is ever tried.
//   pnpm exec tsx --tsconfig packages/desktop/tsconfig.json --test packages/desktop/src/main/training/gatedDownloadRow2923.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { SPEECH_MODEL_CATALOG } from "@orvlet/shared/document-parser-models";
import { runGatedDownloadJob, type ExportContext } from "./trainingExports.js";

interface Call { step: string; command: string; args: readonly string[]; env: Record<string, string> }

/** A test double for the runner: answers like Hugging Face does for the given scenario. */
function double(scenario: { code: number; lines?: string[] }) {
  const calls: Call[] = [];
  const finished: { error?: string; outputPath?: string; summary?: string }[] = [];
  const context = {
    runner: {
      async runStep(_id: string, step: string, command: string, args: readonly string[], env: Record<string, string> = {}) {
        calls.push({ step, command, args, env });
        return { code: scenario.code, signal: null, lines: scenario.lines ?? [] };
      },
    },
    finish(_id: string, outcome: { error?: string; outputPath?: string; summary?: string }) {
      finished.push(outcome);
    },
  } as unknown as ExportContext;
  return { context, calls, finished };
}

const csm = SPEECH_MODEL_CATALOG.find((entry) => entry.id === "csm-1b")!;
const run = (context: ExportContext, token?: string) =>
  runGatedDownloadJob(context, { id: "job1" } as never, { python: "/addon/python3", repository: csm.repository, directory: "/models/sesame--csm-1b", licenseUrl: csm.gated!.licenseUrl, token, networkEnv: {} });

test("CSM and Orpheus are listed with their ORIGINAL repositories and licence pages, never a mirror", () => {
  const gated = SPEECH_MODEL_CATALOG.filter((entry) => entry.gated);
  assert.deepEqual(gated.map((entry) => entry.repository).sort(), ["canopylabs/orpheus-3b-0.1-ft", "sesame/csm-1b"]);
  for (const entry of gated) assert.equal(entry.gated!.licenseUrl, `https://huggingface.co/${entry.repository}`);
  assert.ok(!SPEECH_MODEL_CATALOG.some((entry) => /mlx-community\/(csm|orpheus)/iu.test(entry.repository)));
});

test("a 403 from Hugging Face ends the job in the licence state and downloads nothing else", async () => {
  const { context, calls, finished } = double({ code: 1, lines: ["huggingface_hub.errors.GatedRepoError: 403 Client Error. Cannot access gated repo for url https://huggingface.co/sesame/csm-1b/resolve/main/config.json."] });
  await run(context, "hf_user_token");
  assert.equal(calls.length, 1, "exactly one attempt, no fallback repository");
  assert.ok(calls[0]!.args.includes("sesame/csm-1b"));
  assert.ok(!calls[0]!.args.some((arg) => /mlx-community|unsloth/iu.test(arg)));
  assert.match(finished[0]!.error ?? "", /^GATED: sesame\/csm-1b needs its licence accepted on Hugging Face \(https:\/\/huggingface\.co\/sesame\/csm-1b\).*HTTP 403/u);
  assert.equal(finished[0]!.outputPath, undefined);
});

test("a 401 (no or wrong token) is the same licence state", async () => {
  const { context, finished } = double({ code: 1, lines: ["401 Client Error: Unauthorized for url: https://huggingface.co/sesame/csm-1b/resolve/main/config.json", "Invalid credentials in Authorization header"] });
  await run(context);
  assert.match(finished[0]!.error ?? "", /^GATED: .*HTTP 401/u);
});

test("the token reaches the child only through its environment, never argv", async () => {
  const { context, calls, finished } = double({ code: 0 });
  await run(context, "hf_secret_value_123");
  assert.equal(calls[0]!.env.HF_TOKEN, "hf_secret_value_123");
  assert.ok(!JSON.stringify(calls[0]!.args).includes("hf_secret_value_123"));
  assert.ok(calls[0]!.args.includes("-I"));
  assert.equal(finished[0]!.outputPath, "/models/sesame--csm-1b");
  assert.equal(finished[0]!.error, undefined);
});

test("an ordinary failure is not shown as a licence problem", async () => {
  const { context, finished } = double({ code: 1, lines: ["ConnectionError: [Errno 8] nodename nor servname provided, or not known"] });
  await run(context, "hf_x");
  assert.ok(finished[0]!.error);
  assert.ok(!finished[0]!.error!.startsWith("GATED:"));
});
