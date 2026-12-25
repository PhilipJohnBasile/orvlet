// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Rollback netcode check for a generated game (specs/game-engine-mode.md, row 2882). Two copies of
// the project's portable core exchange inputs over a simulated link with latency, jitter and packet
// loss; the local copy predicts the peer's input, rolls back when the real input arrives and
// resimulates. The check passes only when both copies end on the same frame digest.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import type { GameNetplayReport } from "@orvlet/shared/game-engine-mode";

interface InputState { left: boolean; right: boolean; jump: boolean; start: boolean }
interface CoreModule {
  createState(seed: number): unknown;
  step(state: unknown, input: InputState, input2?: InputState): unknown;
  digest(state: unknown): number;
  [key: string]: unknown;
}

function pattern(index: number, phase: number): InputState {
  const step = (index + phase) % 96;
  return { left: false, right: step < 60, jump: step >= 56 && step < 60, start: false };
}

function sameInput(a: InputState, b: InputState): boolean {
  return a.left === b.left && a.right === b.right && a.jump === b.jump && a.start === b.start;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export interface NetplayOptions {
  frames?: number;
  latencyFrames?: number;
  lossPercent?: number;
  seed?: number;
}

/**
 * Runs the deterministic rollback check. `latencyFrames` is one-way delay; `lossPercent` drops that
 * frame's packet, which is then retransmitted at an extra frame of delay (a reliable transport).
 */
export async function runNetplayCheck(root: string, options: NetplayOptions = {}): Promise<GameNetplayReport> {
  const corePath = join(root, "dist/core.mjs");
  const version = (await readFile(corePath)).length;
  const core = (await import(`${pathToFileURL(corePath).href}?v=${version}-${Date.now()}`)) as unknown as CoreModule;
  const frames = Math.max(1, Math.min(100_000, options.frames ?? 900));
  const latency = Math.max(0, Math.min(60, options.latencyFrames ?? 4));
  const loss = Math.max(0, Math.min(100, options.lossPercent ?? 5));
  const seed = options.seed ?? 7;

  // The authoritative copy (with prediction and rollback) and the in-order reference copy.
  let local = core.createState(seed);
  let reference = core.createState(seed);
  let checkpoints: { frame: number; state: unknown }[] = [{ frame: 0, state: clone(local) }];
  const usedLocal: InputState[] = [];
  const usedRemote: InputState[] = [];
  const sentAt: number[] = [];
  const arrived: (InputState | null)[] = [];
  let rollbacks = 0;
  let resimulated = 0;
  let maxDepth = 0;
  let rng = 0x12345678;
  let lastConfirmed = pattern(0, 37);

  const nextRandom = () => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return rng / 4294967296;
  };

  for (let frame = 0; frame < frames; frame += 1) {
    const localInput = pattern(frame, 0);
    const remoteInput = pattern(frame, 37);
    // The remote input is scheduled to arrive after `latency` frames; loss adds one retransmit.
    const drop = nextRandom() * 100 < loss;
    const arrival = frame + latency + (drop ? 1 : 0);
    sentAt[frame] = arrival;
    // Predict the remote input: repeat the last confirmed one, never the current (unknowable) one.
    const predicted = lastConfirmed;
    usedLocal[frame] = localInput;
    usedRemote[frame] = predicted;
    local = core.step(local, localInput, predicted);
    reference = core.step(reference, localInput, remoteInput);
    checkpoints.push({ frame: frame + 1, state: clone(local) });
    if (checkpoints.length > 240) checkpoints.shift();
    // Deliver inputs that arrive now, and roll back if the prediction was wrong.
    for (let sent = Math.max(0, frame - 80); sent <= frame; sent += 1) {
      if (arrived[sent]) continue;
      const expected = sentAt[sent];
      if (expected === undefined || expected > frame) continue;
      const actual = pattern(sent, 37);
      arrived[sent] = actual;
      lastConfirmed = actual;
      if (!sameInput(actual, usedRemote[sent]!)) {
        // Roll back to the checkpoint just before `sent` and replay with the corrected input.
        const checkpoint = [...checkpoints].reverse().find((entry) => entry.frame <= sent);
        if (!checkpoint) continue;
        const depth = frame + 1 - checkpoint.frame;
        maxDepth = Math.max(maxDepth, depth);
        let replayed = clone(checkpoint.state);
        checkpoints = checkpoints.filter((entry) => entry.frame <= checkpoint.frame);
        for (let replayFrame = checkpoint.frame; replayFrame <= frame; replayFrame += 1) {
          const replayLocal = usedLocal[replayFrame]!;
          const replayRemote = arrived[replayFrame] ?? usedRemote[replayFrame]!;
          replayed = core.step(replayed, replayLocal, replayRemote);
          checkpoints.push({ frame: replayFrame + 1, state: clone(replayed) });
          resimulated += 1;
        }
        if (checkpoints.length > 240) checkpoints.splice(0, checkpoints.length - 240);
        local = replayed;
        rollbacks += 1;
      }
    }
  }
  // Drain the remaining packets in order and compare the final digests.
  for (let frame = 0; frame < frames; frame += 1) if (!arrived[frame]) arrived[frame] = pattern(frame, 37);
  let drained = core.createState(seed);
  for (let frame = 0; frame < frames; frame += 1) drained = core.step(drained, usedLocal[frame]!, arrived[frame]!);
  const finalDigestA = core.digest(local);
  const finalDigestB = core.digest(drained);
  const referenceDigest = core.digest(reference);
  return {
    version: 1,
    id: `netplay-${randomUUID().slice(0, 8)}`,
    createdAt: new Date().toISOString(),
    mode: "rollback",
    frames,
    latencyFrames: latency,
    lossPercent: loss,
    rollbacks,
    resimulatedFrames: resimulated,
    maxRollbackDepth: maxDepth,
    digestMatch: finalDigestA === finalDigestB && finalDigestB === referenceDigest,
    finalDigestA,
    finalDigestB,
    players: 2,
    notes: [
      `one-way latency ${latency} frames (${Math.round((latency / 60) * 1000)} ms at 60 Hz), ${loss}% packet loss with one retransmit`,
      finalDigestA === finalDigestB && finalDigestB === referenceDigest ? "rollback state matched the in-order reference" : "rollback state diverged from the in-order reference",
    ],
  };
}
