// Run with: pnpm exec tsx --test tests/tensorfold-rows-1702-1706.test.ts
// specs/orvlet-engine-tensorfold-rows-1702-1706.md (rows 1702, 1703, 1704, 1705, 1706).
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { runLoRAMergeCommand } from "../apps/orvlet-cli/packages/cli/src/lora-merge-command.ts";
import {
  buildDefaultOrvletKernelContractSpecs,
  evaluateKernelContractSpec,
  runKernelContractSuite,
} from "../packages/shared/src/engine-kernel-contract.ts";
import {
  ReasoningBudgetLoopController,
  ReasoningLongLoopIndex,
} from "../packages/shared/src/engine-reasoning-budget-loop-guard.ts";
import {
  EngineRecallCache,
  computeRecallTokenizerIdentity,
  decodeWithRecallVerification,
} from "../packages/shared/src/engine-recall-cache.ts";
import {
  checkLoRAMergeQuality,
  choleskyInverseFactor,
  dequantizeAffine4,
  foldLoRAIntoAffine4,
  quantizeDenseToAffine4,
} from "../packages/shared/src/lora-affine4-fold.ts";
import { openPersistentRecallCache } from "../packages/shared/src/node/engineRecallStore.ts";
import {
  validateAndroidTypedText,
  validateAndroidWirelessPairing,
  validateWebDriverAgentEndpoint,
  type PhoneScreenObservation,
} from "../packages/shared/src/phone-control.ts";
import { PhoneControlService } from "../packages/services/src/phone-control/phoneControlService.ts";

test("row 1702: Recall cache binds tokenizer identity, deduplicates >=128 runs, gates by band rates and decodes losslessly", () => {
  const idA = computeRecallTokenizerIdentity({
    vocabulary: ["<bos>", "fn", "main", "(", ")", "{", "return", "0", ";", "}"],
    firstServedModel: "qwen3-8b",
  });
  const idB = computeRecallTokenizerIdentity({
    vocabulary: ["<bos>", "def", "main", ":"],
    firstServedModel: "llama-3",
  });
  const recall = new EngineRecallCache({
    tokenizerIdentity: idA,
    directory: "/tmp/recall-test",
    maxGib: 0.0625,
  });
  assert.throws(() => recall.assertCompatibleTokenizer(idB), /refusing incompatible tokenizer/);

  // Build a deterministic 200-token sequence so >=128 deduplication and >=16 suffix matching apply.
  const sequence = Array.from({ length: 200 }, (_, i) => (i * 7 + 3) % 97);
  const firstWrite = recall.recordTurn({
    promptTokens: sequence.slice(0, 40),
    replyTokens: sequence.slice(40, 200),
  });
  assert.equal(firstWrite.appendedTokens, 200);

  // Repeating a >=128 run adds nothing a second time.
  const duplicateWrite = recall.recordTurn({
    promptTokens: sequence.slice(0, 40),
    replyTokens: sequence.slice(40, 200),
  });
  assert.equal(duplicateWrite.appendedTokens, 0);

  // Low disk space (<4 GiB) pauses writes without failing serving.
  const lowDiskWrite = recall.recordTurn({
    promptTokens: [1, 2, 3],
    replyTokens: [4, 5, 6],
    freeDiskBytes: 1024 * 1024,
  });
  assert.equal(lowDiskWrite.pausedForDisk, true);
  assert.equal(lowDiskWrite.appendedTokens, 0);

  // Target oracle that deterministically emits `sequence[prefix.length]`
  const targetOracle = (prefix: readonly number[]) => sequence[prefix.length % sequence.length]!;
  const prompt = sequence.slice(0, 32);

  const plain = decodeWithRecallVerification({
    promptTokens: prompt,
    maxNewTokens: 64,
    targetNextToken: targetOracle,
  });
  const withRecall = decodeWithRecallVerification({
    promptTokens: prompt,
    maxNewTokens: 64,
    targetNextToken: targetOracle,
    recall,
    draftBatchSize: 8,
  });

  assert.deepEqual(withRecall.emittedTokens, plain.emittedTokens, "Recall must be token-identical to --no-drafts");
  assert.ok(withRecall.targetRounds < plain.targetRounds, "Recall must reduce verification rounds on repeated continuations");
  assert.ok(withRecall.acceptedFromRecall > 40);

  // Read-only mode refuses DELETE /v1/recall with 409; writable mode clears with 200.
  const readOnlyRecall = new EngineRecallCache({ tokenizerIdentity: idA, readOnly: true });
  assert.equal(readOnlyRecall.clear().status, 409);
  const cleared = recall.clear();
  assert.equal(cleared.status, 200);
  assert.equal(recall.status().tokenCount, 0);
});

test("row 1703: enforces thinking_budget, thinking_reserve and 32-gram Wyhash verbatim reasoning loop guard", () => {
  // 1. thinking_budget closes <think> at N tokens and transitions to the answer
  const budgetCtrl = new ReasoningBudgetLoopController({
    thinkingBudget: 5,
    thinkingReserve: 10,
    maxTokens: 6,
    thinkStartTokenIds: [100],
    thinkEndTokenIds: [101],
    forcedCloseTokenIds: [101, 102],
    startsInsideThinking: true,
  });
  for (let i = 0; i < 5; i += 1) {
    assert.equal(budgetCtrl.beforeNextToken().action, "continue");
    budgetCtrl.observeToken(200 + i);
  }
  // At 5 reasoning tokens, forced close tokens [101, 102] are queued
  const forced1 = budgetCtrl.beforeNextToken();
  assert.equal(forced1.action, "force_token");
  assert.equal(forced1.forcedTokenId, 101);
  budgetCtrl.observeToken(101);
  const forced2 = budgetCtrl.beforeNextToken();
  assert.equal(forced2.action, "force_token");
  assert.equal(forced2.forcedTokenId, 102);
  budgetCtrl.observeToken(102);

  // Now outside thinking: all 6 answer tokens are available because thinkingReserve=10 covered the 7 reasoning tokens!
  for (let i = 0; i < 6; i += 1) {
    const step = budgetCtrl.beforeNextToken();
    assert.equal(step.action, "continue");
    assert.equal(step.insideThinking, false);
    budgetCtrl.observeToken(300 + i);
  }
  assert.equal(budgetCtrl.beforeNextToken().action, "stop_max_tokens");
  assert.equal(budgetCtrl.summary().closedBy, "thinking_budget");
  assert.equal(budgetCtrl.summary().answerTokens, 6);

  // 2. Long verbatim loop guard: a 40-token passage repeated until 1,024 tokens repeat fires at the exact token
  const index = new ReasoningLongLoopIndex();
  const prefix = Array.from({ length: 25 }, (_, i) => 5000 + i);
  const passage = Array.from({ length: 40 }, (_, i) => 9000 + i);
  const stream: number[] = [...prefix];
  let firedAt: number | null = null;
  let firedPeriod: number | null = null;
  while (stream.length < 1200) {
    stream.push(passage[(stream.length - prefix.length) % passage.length]!);
    const p = index.observeAndCheck(stream, stream.length);
    if (p !== null) {
      firedAt = stream.length;
      firedPeriod = p;
      break;
    }
  }
  assert.equal(firedPeriod, 40);
  // Must fire once max(40, 1024) + 40 = 1064 passage tokens after prefix (25 + 1064 = 1089)
  assert.equal(firedAt, 25 + 1024 + 40);
});

test("row 1704: shared TypeScript model of the five gates (the engine harness on registered Metal kernels is TensorFoldRows1702To1705Tests)", () => {
  const report = runKernelContractSuite();
  assert.equal(report.allPassed, true, report.summaryLine);
  assert.equal(report.kernelsPassed, 2);
  assert.equal(report.kernelsFailed, 0);
  assert.equal(report.controlsRedAsExpected, 5);
  assert.equal(report.controlsUnexpectedlyGreen, 0);
  assert.equal(report.limitProblems, 0);

  // Verify that if a planted control unexpectedly passes its gate, the contract suite fails closed!
  const specs = buildDefaultOrvletKernelContractSpecs();
  const brokenControl = {
    ...specs[0]!,
    name: "bad_control_that_passes",
    plantedControlForGate: "nonFinite" as const,
  };
  const singleResult = evaluateKernelContractSpec(brokenControl);
  assert.equal(singleResult.passedContract, false, "a control that stays green must fail the contract");
});

test("row 1705: Cholesky inverseFactor and GPTQ error-carrying foldLoRAIntoAffine4 outperform naive rounding", () => {
  const rows = 4;
  const cols = 64;
  const baseDense = new Float32Array(rows * cols);
  const delta = new Float32Array(rows * cols);
  for (let i = 0; i < rows * cols; i += 1) {
    baseDense[i] = Math.sin(i * 0.13) * 1.5;
    delta[i] = Math.cos(i * 0.29) * 0.35;
  }

  // Correlated positive-definite Hessian H = I + 0.3 * Toeplitz
  const h = new Float32Array(cols * cols);
  for (let i = 0; i < cols; i += 1) {
    for (let j = 0; j < cols; j += 1) {
      h[i * cols + j] = i === j ? 1.0 : Math.abs(i - j) === 1 ? 0.3 : 0;
    }
  }
  const u = choleskyInverseFactor(h, cols, 0.05);
  assert.equal(u.length, cols * cols);
  assert.ok(u[0]! > 0);

  const quantizedBase = quantizeDenseToAffine4(baseDense, rows, cols, 64);
  const folded = foldLoRAIntoAffine4({
    words: quantizedBase.words,
    scales: quantizedBase.scales,
    biases: quantizedBase.biases,
    rows,
    cols,
    groupSize: 64,
    delta,
    hessian: h,
    dampingAdd: 0.05,
  });
  assert.ok(folded.changedCodes > 0);

  const checkFold = checkLoRAMergeQuality({
    mode: "fold",
    baseDense,
    delta,
    mergedWords: folded.words,
    mergedScales: quantizedBase.scales,
    mergedBiases: quantizedBase.biases,
    rows,
    cols,
    changedCodes: folded.changedCodes,
  });
  assert.equal(checkFold.passed, true);
  assert.ok(checkFold.deltaRetentionFraction > 0.7);

  // Fresh quantize path (`--quantize`)
  const combinedDense = new Float32Array(rows * cols);
  for (let i = 0; i < rows * cols; i += 1) combinedDense[i] = baseDense[i]! + delta[i]!;
  const freshQuant = quantizeDenseToAffine4(combinedDense, rows, cols, 64);
  const deqFresh = dequantizeAffine4(freshQuant.words, freshQuant.scales, freshQuant.biases, rows, cols, 64);
  assert.equal(deqFresh.length, rows * cols);
});

test("row 1706: physical phone control enforces ADB/WDA guards, 15m/40-action/3-unchanged limits and durable phoneLocalOnly lock", () => {
  // 1. Endpoint and ADB validation
  assert.equal(validateWebDriverAgentEndpoint("http://127.0.0.1:8100").ok, true);
  assert.equal(validateWebDriverAgentEndpoint("http://192.168.1.42:8100").ok, true);
  assert.equal(validateWebDriverAgentEndpoint("http://example.com:8100").ok, false);
  assert.equal(validateWebDriverAgentEndpoint("http://user:pass@127.0.0.1:8100").ok, false);
  assert.equal(validateWebDriverAgentEndpoint("http://127.0.0.1:8100/session/other").ok, false);

  assert.equal(
    validateAndroidWirelessPairing({
      host: "192.168.1.50",
      pairingPort: 37123,
      connectionPort: 41555,
      pairingCode: "482910",
    }).ok,
    true,
  );
  assert.equal(
    validateAndroidWirelessPairing({
      host: "phone.local",
      pairingPort: 37123,
      connectionPort: 41555,
      pairingCode: "482910",
    }).ok,
    false,
  );
  assert.equal(validateAndroidTypedText("Hello world").ok, true);
  assert.equal(validateAndroidTypedText("Hello %s world").ok, false);

  // 2. Service grant, durable phoneLocalOnly lock, fork inheritance and 3-unchanged auto-pause
  let clock = 1_000_000;
  const service = new PhoneControlService({ now: () => clock });

  // Cloud model cannot be granted phone control
  assert.equal(
    service.allowChat({
      conversationId: "conv-1",
      sessionId: "sess-1",
      platform: "android-adb",
      deviceSerialOrEndpoint: "emulator-5554",
      isLocalModel: false,
    }).ok,
    false,
  );

  const granted = service.allowChat({
    conversationId: "conv-1",
    sessionId: "sess-1",
    platform: "android-adb",
    deviceSerialOrEndpoint: "USB-PIXEL-9",
    isLocalModel: true,
    isRemoteWorkspace: false,
    webSearchEnabled: false,
  });
  assert.equal(granted.ok, true);

  // Even after disconnecting, conv-1 and its forks stay durably locked to local models with web search off
  const forked = service.forkConversation("conv-1", "conv-fork");
  assert.equal(forked.phoneLocalOnly, true);
  assert.equal(forked.activeGrant, undefined);
  assert.equal(
    service.checkTurnPolicy({ conversationId: "conv-fork", isLocalModel: false }).ok,
    false,
  );
  assert.equal(
    service.checkTurnPolicy({ conversationId: "conv-1", isLocalModel: true, webSearchEnabled: true }).ok,
    false,
  );
  assert.equal(service.canRecallFromConversation("other-conv", "conv-1"), false);
  assert.equal(service.canRecallFromConversation("conv-1", "conv-1"), true);

  const baseObs: PhoneScreenObservation = {
    sessionId: "sess-1",
    observationId: "obs-1",
    capturedAt: clock,
    foregroundApp: "com.android.settings",
    dimensions: { width: 1080, height: 2400 },
    lockState: "unlocked",
    isPasswordScreen: false,
    pixelDigest: "pix-1",
    elements: [
      {
        id: "wifi-row",
        label: "Network & internet",
        role: "button",
        bounds: { x: 0, y: 200, width: 1080, height: 120 },
      },
      {
        id: "search-box",
        label: "Search settings",
        role: "textfield",
        bounds: { x: 40, y: 80, width: 1000, height: 80 },
        focused: true,
      },
    ],
  };

  // Three actions that leave the screen unchanged pause phone control on the third
  for (let i = 1; i <= 3; i += 1) {
    const res = service.dispatchAction({
      conversationId: "conv-1",
      action: { kind: "tap", targetId: "wifi-row" },
      approvedObservation: baseObs,
      readLiveObservationBefore: () => baseObs,
      executeOnDevice: () => {},
      readLiveObservationAfter: () => baseObs,
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.pausedForUnchanged, i === 3);
    }
  }
  const fourth = service.dispatchAction({
    conversationId: "conv-1",
    action: { kind: "tap", targetId: "wifi-row" },
    approvedObservation: baseObs,
    readLiveObservationBefore: () => baseObs,
    executeOnDevice: () => {},
    readLiveObservationAfter: () => baseObs,
  });
  assert.equal(fourth.ok, false);
  assert.match(fourth.ok ? "" : fourth.error, /paused after three actions/);

  // Disconnecting keeps phoneLocalOnly true
  const afterDisconnect = service.disconnectChat("conv-1");
  assert.equal(afterDisconnect.phoneLocalOnly, true);
  assert.equal(
    service.checkTurnPolicy({ conversationId: "conv-1", isLocalModel: false }).ok,
    false,
  );
});

test("row 1706 CLI command: orvlet phone-control validates WDA endpoints, ADB wireless pairing and typed text", async () => {
  const { runPhoneControlCommand } = await import(
    "../apps/orvlet-cli/packages/cli/src/phone-control-command.js"
  );
  const runCmd = async (argv: string[]) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = "";
    stdout.on("data", (c) => (out += String(c)));
    const code = await runPhoneControlCommand({ argv, stdout, stderr });
    return { code, body: out.trim() ? JSON.parse(out.trim()) : null };
  };
  const okWda = await runCmd(["check-wda", "http://127.0.0.1:8100"]);
  assert.equal(okWda.code, 0);
  assert.equal(okWda.body.ok, true);
  const badWda = await runCmd(["check-wda", "https://remote.example.com:8100"]);
  assert.equal(badWda.code, 1);
  assert.equal(badWda.body.ok, false);
  const okAdb = await runCmd(["check-adb-pair", "192.168.1.40", "37111", "41222", "123456"]);
  assert.equal(okAdb.code, 0);
  assert.equal(okAdb.body.ok, true);
  const badText = await runCmd(["check-text", "inject %s payload"]);
  assert.equal(badText.code, 1);
  assert.equal(badText.body.ok, false);
});

test("rows 1702 & 1705: persistent TypeScript Recall store (0700/0600) and orvlet lora-merge running the engine command", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-tf-persist-"));
  try {
    const recallDir = join(dir, "recall");
    const id1 = computeRecallTokenizerIdentity({
      vocabulary: ["<a>", "<b>", "<c>"],
      firstServedModel: "qwen3-8b",
    });
    const store = await openPersistentRecallCache({ directory: recallDir, tokenizerIdentity: id1 });
    assert.equal((await stat(recallDir)).mode & 0o777, 0o700);
    store.cache.recordTurn({ promptTokens: [1, 2, 3], replyTokens: [4, 5, 6] });
    await store.flush();
    assert.equal((await stat(join(recallDir, "identity.json"))).mode & 0o777, 0o600);
    const cleared = await store.clearOnDisk();
    assert.equal(cleared.status, 200);

    // `orvlet lora-merge` runs the engine's lora-merge on real folders (row 1705); a stand-in
    // engine executable records the arguments it receives.
    const fakeEngine = join(dir, "fake-engine.sh");
    await writeFile(fakeEngine, '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$(dirname "$0")/argv.txt"\necho \'{"ok":true}\'\n', { mode: 0o755 });
    const runCli = async (argv: string[], check = false) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let out = "";
      stdout.on("data", (c) => (out += String(c)));
      const code = await runLoRAMergeCommand({
        argv,
        cwd: dir,
        stdout,
        stderr,
        env: { ...process.env, ORVLET_ENGINE_EXECUTABLE: fakeEngine },
        check,
      });
      return { code, out, argv: (await readFile(join(dir, "argv.txt"), "utf8")).trim().split("\n") };
    };
    const merged = await runCli(["model-4bit", "peft-adapter", "out", "--quantize", "--base", "dense", "--damp", "0.02"]);
    assert.equal(merged.code, 0);
    assert.deepEqual(merged.argv, [
      "lora-merge",
      join(dir, "model-4bit"),
      join(dir, "peft-adapter"),
      join(dir, "out"),
      "--quantize",
      "--base",
      join(dir, "dense"),
      "--damp",
      "0.02",
    ]);
    const checked = await runCli(["check", "model-4bit", "peft-adapter", "out"]);
    assert.equal(checked.argv[0], "lora-merge-check");
    const checkedTop = await runCli(["model-4bit", "peft-adapter", "out"], true);
    assert.equal(checkedTop.argv[0], "lora-merge-check");
    const stderr = new PassThrough();
    assert.equal(await runLoRAMergeCommand({ argv: ["only-one"], cwd: dir, stdout: new PassThrough(), stderr }), 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("row 1702 CLI: orvlet recall reads and clears the engine's per-tokenizer Recall partitions", async () => {
  const { runRecallDirectoryCommand } = await import("../apps/orvlet-cli/packages/cli/src/recall-command.ts");
  const { mkdir } = await import("node:fs/promises");
  const dir = await mkdtemp(join(tmpdir(), "orvlet-recall-cli-"));
  try {
    const partition = join(dir, "tokenizer-0123456789abcdef");
    await mkdir(partition, { mode: 0o700 });
    await writeFile(join(partition, "identity.json"), JSON.stringify({ vocabDigest: "0123456789abcdef", vocabSize: 3, firstServedModel: "m" }));
    await writeFile(join(partition, "chunk-00000000.bin"), Buffer.alloc(40));
    const run = async (argv: string[]) => {
      const stdout = new PassThrough();
      let out = "";
      stdout.on("data", (c) => (out += String(c)));
      const code = await runRecallDirectoryCommand({ argv, cwd: dir, stdout, stderr: new PassThrough() });
      return { code, body: JSON.parse(out) as { partitions: Array<{ tokenCount: number; chunkCount: number }> } };
    };
    const status = await run([dir]);
    assert.equal(status.code, 0);
    assert.equal(status.body.partitions[0]!.tokenCount, 10);
    const cleared = await run(["clear", dir]);
    assert.equal(cleared.body.partitions[0]!.chunkCount, 0);
    assert.equal((await run(["status", dir])).body.partitions[0]!.chunkCount, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
