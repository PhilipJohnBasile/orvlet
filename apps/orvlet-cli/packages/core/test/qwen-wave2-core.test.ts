// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure-CPU verification for Wave 2 CUA normalized coordinate boundary, UMA image budget,
// wire-only prompt context ordering, atomic tool-turn compaction boundary, bounded-quantifier
// secret scanner, and UMA memory-pressure microcompaction (`specs/qwen-execution-hardening.md` §13–§14).

import assert from "node:assert/strict";
import test from "node:test";
import { CompactTrigger, MicrocompactTrigger } from "@orvlet/contracts";
import { scanTextForSecrets } from "@orvlet/shared/secret-text-redaction";
import {
  alignZoomCropToViTGrid,
  assertBrowserNormalizedCoordinatePolicy,
  resolveDesktopCoordinateBoundary,
} from "../src/tool/handlers/computer-use-coordinate-boundary.js";
import { enforceImageUrlBudget } from "../src/compact/image-budget.js";
import { reorderPromptContextForWire } from "../src/runtime/helpers/prompt-context-order.js";
import { buildProviderRequestMessages } from "../src/runtime/helpers/provider-request-messages.js";
import { alignCompactionBoundaryToCompleteToolTurns } from "../src/compact/retained-compaction-tail.js";
import { selectCompactEntries } from "../src/runtime/helpers/compact-selection.js";
import { MemoryPressureMonitor } from "../src/compact/memory-pressure-monitor.js";
import { maybeLocalMicrocompactMessages } from "../src/compact/microcompact.js";
import { assertNoSecrets, MemoryStoreError } from "../src/memory/store-guards.js";
import type { RuntimeMessageEntry } from "../src/agent/message-history.js";

test("W2 §13 normalized 0..1000 CUA boundary fails closed without basis, enforces browser DOM refs, and snaps ViT crops", () => {
  // Missing basis fails closed (never silently passes 0..1000 as raw pixels).
  const missingBasis = resolveDesktopCoordinateBoundary({
    x: 500,
    y: 250,
    coordinateSpace: "normalized_1000",
  });
  assert.equal(missingBasis.ok, false);
  if (!missingBasis.ok) assert.equal(missingBasis.code, "missing_coordinate_basis");

  // Out-of-range normalized coordinates fail closed.
  const outOfRange = resolveDesktopCoordinateBoundary({
    x: 1200,
    y: 500,
    coordinateSpace: "normalized_1000",
    basis: { width: 1440, height: 900 },
  });
  assert.equal(outOfRange.ok, false);
  if (!outOfRange.ok) assert.equal(outOfRange.code, "out_of_range_normalized_coordinate");

  // Valid normalized conversion maps cleanly onto observed window dimensions.
  const mapped = resolveDesktopCoordinateBoundary({
    x: 500,
    y: 1000,
    coordinateSpace: "normalized_1000",
    basis: { width: 1440, height: 900 },
  });
  assert.deepEqual(mapped, { ok: true, x: 720, y: 899 });

  // Browser CSS coordinates are rejected in normalized mode unless a DOM ref is supplied.
  const rawBrowserClick = assertBrowserNormalizedCoordinatePolicy({
    toolName: "browser_click",
    coordinateSpace: "normalized_1000",
    hasDomRef: false,
    hasRawCoordinates: true,
  });
  assert.equal(rawBrowserClick.ok, false);
  if (!rawBrowserClick.ok) assert.equal(rawBrowserClick.code, "browser_ref_required");

  const refBrowserClick = assertBrowserNormalizedCoordinatePolicy({
    toolName: "browser_click",
    coordinateSpace: "normalized_1000",
    hasDomRef: true,
    hasRawCoordinates: false,
  });
  assert.equal(refBrowserClick.ok, true);

  // 32px ViT alignment and 8x max upscale cap.
  const crop = alignZoomCropToViTGrid({
    sourceWidth: 100,
    sourceHeight: 75,
    requestedScale: 12,
  });
  assert.ok(crop);
  assert.equal(crop.width % 32, 0);
  assert.equal(crop.height % 32, 0);
  assert.ok(crop.upscaleFactor <= 8.5);
});

test("W2 §13 enforceImageUrlBudget evicts oldest screenshots without mutating stored messages", () => {
  const original = [
    {
      role: "tool",
      content: [
        { type: "text" as const, text: "shot 1" },
        { type: "image" as const, mediaType: "image/png", dataUrl: "data:image/png;base64,AAA=" },
      ],
    },
    {
      role: "tool",
      content: [
        { type: "image" as const, mediaType: "image/png", dataUrl: "data:image/png;base64,BBB=" },
      ],
    },
    {
      role: "tool",
      content: [
        { type: "image" as const, mediaType: "image/png", dataUrl: "data:image/png;base64,CCC=" },
      ],
    },
  ];
  const result = enforceImageUrlBudget(original, { maxImages: 1 });
  assert.equal(result.totalImagesBefore, 3);
  assert.equal(result.evictedCount, 2);
  assert.equal(result.retainedCount, 1);
  // Oldest two images replaced; newest kept.
  const firstBlocks = result.messages[0]!.content as Array<{ type: string }>;
  const secondBlocks = result.messages[1]!.content as Array<{ type: string }>;
  const thirdBlocks = result.messages[2]!.content as Array<{ type: string }>;
  const originalFirstBlocks = original[0]!.content as Array<{ type: string }>;
  assert.equal(firstBlocks[1]?.type, "text");
  assert.equal(secondBlocks[0]?.type, "text");
  assert.equal(thirdBlocks[0]?.type, "image");
  // Stored original remains completely untouched.
  assert.equal(originalFirstBlocks[1]?.type, "image");
});

test("W2 §14 wire-only prompt context ordering moves trailing harness reminders ahead of user prompt without mutating history", () => {
  const userEntry: RuntimeMessageEntry = {
    kind: "message",
    message: {
      role: "user",
      content: [
        { type: "text", text: "Fix the failing parser test in foo.ts" },
        { type: "text", text: "<system-reminder>Workspace policy reminder</system-reminder>" },
        { type: "text", text: "<memory-catalog>Recalled memories</memory-catalog>" },
      ],
    },
  };
  const direct = reorderPromptContextForWire([userEntry.message]);
  assert.equal(direct.reorderedCount, 1);
  const blocks = direct.messages[0]?.content as Array<{ type: string; text: string }>;
  assert.equal(blocks[0]?.text, "<system-reminder>Workspace policy reminder</system-reminder>");
  assert.equal(blocks[1]?.text, "<memory-catalog>Recalled memories</memory-catalog>");
  assert.equal(blocks[2]?.text, "Fix the failing parser test in foo.ts");

  // End-to-end through buildProviderRequestMessages leaves stored RuntimeMessageEntry untouched.
  const projected = buildProviderRequestMessages({ entries: [userEntry], applyCacheControl: false });
  const wireBlocks = projected.messages[0]?.content as Array<{ type: string; text: string }>;
  assert.equal(wireBlocks[wireBlocks.length - 1]?.text, "Fix the failing parser test in foo.ts");
  assert.equal(
    (userEntry.message.content as Array<{ text: string }>)[0]?.text,
    "Fix the failing parser test in foo.ts",
  );
});

test("W2 §14 retained-compaction-tail never splits an assistant tool_call from its tool result", () => {
  const user1: RuntimeMessageEntry = { kind: "message", message: { role: "user", content: "step 1" } };
  const asst1: RuntimeMessageEntry = {
    kind: "message",
    message: {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "tc_split", name: "Read", input: { file_path: "a.ts" } }],
    },
  };
  const tool1: RuntimeMessageEntry = {
    kind: "message",
    message: { role: "tool", toolCallId: "tc_split", toolName: "Read", content: "file body" },
  };
  const aligned = alignCompactionBoundaryToCompleteToolTurns([user1, asst1], [tool1]);
  assert.equal(aligned.adjustedCount, 1);
  assert.equal(aligned.entriesForSummary.length, 1);
  assert.equal(aligned.preservedEntries.length, 2);
  assert.equal(aligned.preservedEntries[0]?.kind === "message" ? aligned.preservedEntries[0].message.role : "", "assistant");

  // Also verify selectCompactEntries keeps tool-call/result pairs intact.
  const asst2: RuntimeMessageEntry = { kind: "message", message: { role: "assistant", content: "done" } };
  const selection = selectCompactEntries({
    entries: [user1, asst1, tool1, asst2],
    trigger: CompactTrigger.Auto,
  });
  const firstPreserved = selection.preservedEntries[0];
  assert.notEqual(
    firstPreserved?.kind === "message" ? firstPreserved.message.role : undefined,
    "tool",
  );
});

test("W2 §14 ReDoS-safe bounded-quantifier secret scanner catches multi-cloud credentials and refuses memory writes", () => {
  const samples = [
    ["aws_access_key", "AKIA1234567890ABCDEF"],
    ["alibaba_access_key", "LTAI5t9AbCdEfGhIjKlMnOpQ"],
    ["huggingface_token", "hf_AbCdEfGhIjKlMnOpQrStUvWxYz"],
    ["openai_legacy_key", `sk-${"a".repeat(20)}T3BlbkFJ${"b".repeat(24)}`],
    ["stripe_restricted_key", "rk_live_1234567890abcdef123456"],
    ["gitlab_pat", "glpat-AbCdEf1234567890"],
    ["pem_private_key", "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----"],
  ] as const;

  for (const [expectedKind, value] of samples) {
    const findings = scanTextForSecrets(`leaked=${value}`);
    assert.ok(
      findings.some((f) => f.kind === expectedKind),
      `Expected ${expectedKind} finding for synthetic credential`,
    );
    assert.throws(() => assertNoSecrets([value]), MemoryStoreError);
  }

  // Linear-time ReDoS check on long non-matching prefix.
  const t0 = performance.now();
  const res = scanTextForSecrets(`sk-${"a".repeat(20_000)}!`);
  assert.equal(res.length, 0);
  assert.ok(performance.now() - t0 < 250, "Bounded secret scan should finish well under 250ms");
});

test("W2 §14 MemoryPressureMonitor triggers microcompaction on sustained UMA RSS spikes", () => {
  const GiB = 1024 * 1024 * 1024;
  const monitor = new MemoryPressureMonitor({
    capacity: 4,
    rssThresholdBytes: 4 * GiB,
    sustainedSamples: 2,
    spikeDeltaBytes: 512 * 1024 * 1024,
  });

  assert.equal(monitor.record({ timestampMs: 1, rssBytes: 2 * GiB }).triggered, false);
  assert.equal(monitor.record({ timestampMs: 2, rssBytes: 4.2 * GiB }).triggered, true); // rapid spike >= 512 MiB above 75% threshold

  const sustainedMonitor = new MemoryPressureMonitor({
    capacity: 4,
    rssThresholdBytes: 4 * GiB,
    sustainedSamples: 2,
    spikeDeltaBytes: 2 * GiB,
  });
  assert.equal(sustainedMonitor.record({ timestampMs: 1, rssBytes: 4.1 * GiB }).triggered, false);
  const sustained = sustainedMonitor.record({ timestampMs: 2, rssBytes: 4.2 * GiB });
  assert.equal(sustained.triggered, true);
  assert.equal(sustained.reason, "sustained_rss_pressure");

  // Feeding memoryPressureTriggered=true triggers microcompaction even far below text token threshold.
  const largeBody = "x".repeat(4_000);
  const micro = maybeLocalMicrocompactMessages({
    config: { thresholdTokens: 999_999, keepRecentToolResults: 1, minTokenSavings: 32 },
    memoryPressureTriggered: sustained.triggered,
    messages: [
      { role: "user", content: "inspect files" },
      { role: "assistant", content: "", toolCalls: [{ id: "r1", name: "Read", input: { file_path: "a.ts" } }] },
      { role: "tool", toolCallId: "r1", toolName: "Read", content: largeBody },
      { role: "assistant", content: "", toolCalls: [{ id: "r2", name: "Read", input: { file_path: "b.ts" } }] },
      { role: "tool", toolCallId: "r2", toolName: "Read", content: "recent" },
    ],
  });
  assert.equal(micro.decision.reason, "applied");
  assert.equal(micro.decision.trigger, MicrocompactTrigger.TokenPressure);
  assert.deepEqual(micro.payload?.clearedToolCallIds, ["r1"]);
});
