// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2643 (specs/video-storyboards-row2643.md): pure story-to-shot planning, strict Zod model
// JSON validation, 2-minute duration cap, reordering, continuity alignment and stale join checks.
// Run with: pnpm exec tsx --test packages/shared/test/video-storyboard.row2643.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildStoryboardPlanMessages,
  createInitialStoryboardShots,
  formatStoryboardDuration,
  isFinalClipStale,
  isShotContinuityAligned,
  moveStoryboardShot,
  parseModelStoryboardPlan,
  planStoryDeterministic,
  reorderStoryboardShots,
  storyboardTotalDurationSeconds,
  validateStoryboardShots,
  VIDEO_STORYBOARD_MAX_TOTAL_SECONDS,
  type StoryboardShot,
} from "../src/index.js";

test("deterministic planner splits multi-sentence and single-sentence stories within <=120 s cap", () => {
  const story =
    "A crimson lantern flickers on a misty pier at dawn. A wooden skiff pushes off into the still harbor. Golden sunlight breaks over the lighthouse as the boat glides toward the horizon.";
  const plan = planStoryDeterministic(story, { targetDurationSeconds: 15, maxShotSeconds: 6 });
  assert.equal(plan.shots.length, 3);
  assert.equal(storyboardTotalDurationSeconds(plan.shots), 15);
  assert.equal(validateStoryboardShots(plan.shots, { maxShotSeconds: 6 }).length, 0);
  assert.match(plan.shots[0]!.prompt, /crimson lantern/i);
  assert.match(plan.shots[1]!.continuityNote, /Shot 1/i);
  assert.match(plan.shots[2]!.continuityNote, /Shot 2/i);

  // Single-sentence paragraph still produces a 3-shot visual sequence.
  const single = planStoryDeterministic("A red fox trots silently across a snowy footbridge at dusk.");
  assert.equal(single.shots.length, 3);
  assert.ok(storyboardTotalDurationSeconds(single.shots) <= VIDEO_STORYBOARD_MAX_TOTAL_SECONDS);

  // Even a huge requested budget is strictly capped at 120 seconds (2:00).
  const capped = planStoryDeterministic(story, { targetDurationSeconds: 999, shotCount: 10, maxShotSeconds: 20 });
  assert.ok(storyboardTotalDurationSeconds(capped.shots) <= 120);
  assert.equal(formatStoryboardDuration(120), "2:00");
  assert.equal(formatStoryboardDuration(65), "1:05");
});

test("model JSON plan parser strips thinking/fences and strictly enforces schema and 120 s budget", () => {
  const messages = buildStoryboardPlanMessages("A cyclist crosses an empty bridge before sunrise.", {
    targetDurationSeconds: 18,
    maxShotSeconds: 6,
    shotCount: 3,
  });
  assert.equal(messages.length, 2);
  assert.match(messages[0]!.content, /120 seconds/);

  const validRaw = `<think>Planning three visual beats.</think>
\`\`\`json
{
  "title": "Dawn Crossing",
  "shots": [
    { "title": "Bridge Approach", "prompt": "Wide shot of a cyclist entering a misty steel bridge", "durationSeconds": 4, "cameraNote": "Slow tracking wide", "continuityNote": "Opening shot" },
    { "title": "Mid-Span Pedaling", "prompt": "Medium side shot continuing from the bridge entry as mist parts", "durationSeconds": 5, "cameraNote": "Side dolly", "continuityNote": "Continue from Shot 1 last frame" },
    { "title": "Sunrise Exit", "prompt": "Pull back as warm sunrise hits the cyclist exiting the bridge", "durationSeconds": 4, "cameraNote": "Pull back wide", "continuityNote": "Continue from Shot 2 last frame" }
  ]
}
\`\`\``;
  const parsed = parseModelStoryboardPlan(validRaw, { maxShotSeconds: 8 });
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.title, "Dawn Crossing");
    assert.equal(parsed.shots.length, 3);
    assert.equal(storyboardTotalDurationSeconds(parsed.shots), 13);
  }

  // Over-budget plan (>120 s total) must be rejected cleanly.
  const overBudget = JSON.stringify({
    shots: Array.from({ length: 13 }, (_, index) => ({
      title: `Shot ${index + 1}`,
      prompt: `Beat ${index + 1} visual action`,
      durationSeconds: 10,
    })),
  });
  const rejected = parseModelStoryboardPlan(overBudget);
  assert.equal(rejected.ok, false);
  if (!rejected.ok) assert.match(rejected.reason, /120 s/);

  // Non-JSON garbage is rejected.
  const garbage = parseModelStoryboardPlan("Here is your storyboard: shot 1 is nice.");
  assert.equal(garbage.ok, false);
});

test("reordering preserves generated clips while accurately flagging continuity alignment and stale joins", () => {
  const sha = (char: string) => char.repeat(64);
  const baseShots = createInitialStoryboardShots(
    planStoryDeterministic("First beat happens. Second beat unfolds. Third beat resolves.", { targetDurationSeconds: 12 }).shots,
  );
  const readyShots: StoryboardShot[] = [
    {
      ...baseShots[0]!,
      status: "ready",
      clipPath: ".orvlet/storyboards/sb_1/shots/shot-1/clip.mp4",
      clipSha256: sha("1"),
      lastFramePath: ".orvlet/storyboards/sb_1/shots/shot-1/last-frame.png",
      lastFrameSha256: sha("a"),
      continuity: { conditionedFromShotId: null, conditionedFromFramePath: null, conditionedFromFrameSha256: null },
    },
    {
      ...baseShots[1]!,
      status: "ready",
      clipPath: ".orvlet/storyboards/sb_1/shots/shot-2/clip.mp4",
      clipSha256: sha("2"),
      lastFramePath: ".orvlet/storyboards/sb_1/shots/shot-2/last-frame.png",
      lastFrameSha256: sha("b"),
      continuity: {
        conditionedFromShotId: "shot-1",
        conditionedFromFramePath: ".orvlet/storyboards/sb_1/shots/shot-1/last-frame.png",
        conditionedFromFrameSha256: sha("a"),
      },
    },
    {
      ...baseShots[2]!,
      status: "ready",
      clipPath: ".orvlet/storyboards/sb_1/shots/shot-3/clip.mp4",
      clipSha256: sha("3"),
      lastFramePath: ".orvlet/storyboards/sb_1/shots/shot-3/last-frame.png",
      lastFrameSha256: sha("c"),
      continuity: {
        conditionedFromShotId: "shot-2",
        conditionedFromFramePath: ".orvlet/storyboards/sb_1/shots/shot-2/last-frame.png",
        conditionedFromFrameSha256: sha("b"),
      },
    },
  ];

  assert.equal(isShotContinuityAligned(readyShots, 0), true);
  assert.equal(isShotContinuityAligned(readyShots, 1), true);
  assert.equal(isShotContinuityAligned(readyShots, 2), true);

  const finalClip = {
    path: ".orvlet/storyboards/sb_1/renders/final-1.mp4",
    provenancePath: ".orvlet/storyboards/sb_1/renders/final-1.provenance.json",
    sha256: sha("f"),
    bytes: 4096,
    durationSeconds: 12,
    frames: 288,
    width: 512,
    height: 320,
    fps: 24,
    shotOrder: ["shot-1", "shot-2", "shot-3"],
    shotClipSha256s: [sha("1"), sha("2"), sha("3")],
    renderedAt: "2026-11-20T00:00:00.000Z",
  };
  assert.equal(isFinalClipStale({ shots: readyShots, finalClip }), false);

  // Move shot-3 to index 0 before final render: clips stay intact, order becomes [shot-3, shot-1, shot-2].
  const reordered = moveStoryboardShot(readyShots, "shot-3", 0);
  assert.deepEqual(
    reordered.map((shot) => shot.id),
    ["shot-3", "shot-1", "shot-2"],
  );
  assert.equal(reordered[0]!.clipSha256, sha("3"));
  assert.equal(isShotContinuityAligned(reordered, 0), false);
  assert.equal(isShotContinuityAligned(reordered, 1), false);
  assert.equal(isShotContinuityAligned(reordered, 2), true);
  assert.equal(isFinalClipStale({ shots: reordered, finalClip }), true);

  // reorderStoryboardShots swaps indices cleanly and handles out-of-bounds safely.
  const swapped = reorderStoryboardShots(reordered, 1, 2);
  assert.deepEqual(
    swapped.map((shot) => shot.id),
    ["shot-3", "shot-2", "shot-1"],
  );
  assert.deepEqual(
    reorderStoryboardShots(swapped, -1, 5).map((shot) => shot.id),
    ["shot-3", "shot-2", "shot-1"],
  );

  // Validation catches exceeding 120 s when shots are edited.
  const tooLong = Array.from({ length: 5 }, (_, index) => ({
    id: `shot-${index + 1}`,
    prompt: `Long shot ${index + 1}`,
    durationSeconds: 25,
  }));
  const issues = validateStoryboardShots(tooLong);
  assert.ok(issues.some((issue) => issue.code === "duration-cap-exceeded"));
});
