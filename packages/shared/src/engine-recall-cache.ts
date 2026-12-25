// Cross-request token-ID suffix recall cache for lossless speculative drafting
// (specs/orvlet-engine-tensorfold-rows-1702-1706.md, row 1702).
import { sha256HexPure } from "./quality-canons.js";

export const RECALL_MATCH_BANDS = [16, 32, 64] as const;
export const RECALL_MIN_MATCH_TOKENS = 16;
export const RECALL_DEDUPE_RUN_TOKENS = 128;
export const RECALL_CHUNK_MAX_TOKENS = 1_048_576;
export const RECALL_DEFAULT_MAX_GIB = 0.0625;
export const RECALL_MIN_FREE_DISK_BYTES = 4 * 1024 * 1024 * 1024;
export const RECALL_QUIET_ROUNDS_AFTER_ZERO_LAND = 4;
export const RECALL_PROBE_INITIAL_EVERY = 32;
export const RECALL_PROBE_MAX_EVERY = 1024;

export interface RecallTokenizerIdentity {
  vocabDigest: string;
  vocabSize: number;
  firstServedModel: string;
}

export function computeRecallTokenizerIdentity(input: {
  vocabulary: readonly string[];
  merges?: readonly string[];
  addedTokens?: readonly string[];
  firstServedModel: string;
}): RecallTokenizerIdentity {
  const payload = JSON.stringify({
    v: input.vocabulary,
    m: input.merges ?? [],
    a: input.addedTokens ?? [],
    size: input.vocabulary.length,
  });
  return {
    vocabDigest: sha256HexPure(payload),
    vocabSize: input.vocabulary.length,
    firstServedModel: input.firstServedModel.trim() || "unknown-model",
  };
}

export interface RecallBandState {
  landed: [number, number, number];
  missed: [number, number, number];
  probeEvery: number;
  sinceLastProbe: number;
  proposals: number;
  proposedTokens: number;
  acceptedTokens: number;
}

export function createInitialRecallBandState(): RecallBandState {
  return {
    landed: [0.75, 2.0, 4.5],
    missed: [0.5, 0.5, 0.5],
    probeEvery: RECALL_PROBE_INITIAL_EVERY,
    sinceLastProbe: 0,
    proposals: 0,
    proposedTokens: 0,
    acceptedTokens: 0,
  };
}

export function recallBandIndexForMatchLength(matchLength: number): 0 | 1 | 2 {
  if (matchLength >= RECALL_MATCH_BANDS[2]) return 2;
  if (matchLength >= RECALL_MATCH_BANDS[1]) return 1;
  return 0;
}

export function recallBandLandingRate(state: RecallBandState, band: 0 | 1 | 2): number {
  return state.landed[band] / (state.landed[band] + state.missed[band]);
}

export function expectedRecallTokens(q: number, draftLength: number): number {
  let total = 1, reach = 1;
  for (let i = 0; i < draftLength; i += 1) {
    reach *= q;
    total += reach;
  }
  return total;
}

export function observeRecallOutcome(
  state: RecallBandState,
  band: 0 | 1 | 2,
  proposed: number,
  accepted: number,
  wasProbing: boolean,
): void {
  state.landed[band] = 0.95 * state.landed[band] + accepted;
  state.missed[band] = 0.95 * state.missed[band] + (accepted < proposed ? 1 : 0);
  state.proposals += 1;
  state.proposedTokens += proposed;
  state.acceptedTokens += accepted;
  if (wasProbing) {
    state.probeEvery =
      2 * accepted >= proposed ? RECALL_PROBE_INITIAL_EVERY : Math.min(RECALL_PROBE_MAX_EVERY, 2 * state.probeEvery);
  }
}

export interface RecallStatusView {
  enabled: boolean;
  readOnly: boolean;
  directory: string;
  tokenizerIdentity: RecallTokenizerIdentity;
  chunkCount: number;
  tokenCount: number;
  bytesInMemory: number;
  bytesOnDisk: number;
  proposals: number;
  proposedTokens: number;
  acceptedTokens: number;
  bandRates: [number, number, number];
  probeEvery: number;
}

export interface RecallProposalDecision {
  propose: boolean;
  draftTokens: number[];
  band: 0 | 1 | 2;
  matchLength: number;
  probing: boolean;
  expectedTokens: number;
}

export class EngineRecallCache {
  readonly tokenizerIdentity: RecallTokenizerIdentity;
  readonly directory: string;
  readonly readOnly: boolean;
  readonly maxBytes: number;
  private chunks: number[][] = [];
  private bandState: RecallBandState = createInitialRecallBandState();
  private quietUntilRoundByStream = new Map<string, number>();

  constructor(options: {
    tokenizerIdentity: RecallTokenizerIdentity;
    directory?: string;
    readOnly?: boolean;
    maxGib?: number;
  }) {
    this.tokenizerIdentity = options.tokenizerIdentity;
    this.directory = options.directory ?? "~/.orvlet/engine-recall";
    this.readOnly = Boolean(options.readOnly);
    const gib = options.maxGib ?? RECALL_DEFAULT_MAX_GIB;
    this.maxBytes = Math.max(4 * 1024 * 1024, Math.round(gib * 1024 * 1024 * 1024));
  }

  assertCompatibleTokenizer(other: RecallTokenizerIdentity): void {
    if (other.vocabDigest !== this.tokenizerIdentity.vocabDigest || other.vocabSize !== this.tokenizerIdentity.vocabSize) {
      throw new Error(
        `Recall directory ${this.directory} was created by tokenizer ${this.tokenizerIdentity.firstServedModel}; refusing incompatible tokenizer ${other.firstServedModel}.`,
      );
    }
  }

  private allTokensFlat(): number[] {
    return this.chunks.flat();
  }

  private containsRun(run: readonly number[]): boolean {
    if (run.length === 0) return true;
    const flat = this.allTokensFlat();
    if (flat.length < run.length) return false;
    const first = run[0]!;
    for (let i = 0; i <= flat.length - run.length; i += 1) {
      if (flat[i] !== first) continue;
      let match = true;
      for (let j = 1; j < run.length; j += 1) {
        if (flat[i + j] !== run[j]) { match = false; break; }
      }
      if (match) return true;
    }
    return false;
  }

  recordTurn(input: {
    promptTokens: readonly number[];
    resumedPrefixCount?: number;
    replyTokens: readonly number[];
    background?: boolean;
    freeDiskBytes?: number;
  }): { appendedTokens: number; pausedForDisk: boolean } {
    if (this.readOnly || input.background) return { appendedTokens: 0, pausedForDisk: false };
    if (input.freeDiskBytes !== undefined && input.freeDiskBytes < RECALL_MIN_FREE_DISK_BYTES) {
      return { appendedTokens: 0, pausedForDisk: true };
    }
    const combined = [...input.promptTokens.slice(Math.max(0, input.resumedPrefixCount ?? 0)), ...input.replyTokens];
    if (combined.length === 0) return { appendedTokens: 0, pausedForDisk: false };
    if (combined.length >= RECALL_DEDUPE_RUN_TOKENS && this.containsRun(combined)) {
      return { appendedTokens: 0, pausedForDisk: false };
    }
    let appended = 0;
    for (const token of combined) {
      let current = this.chunks.at(-1);
      if (!current || current.length >= RECALL_CHUNK_MAX_TOKENS) {
        current = [];
        this.chunks.push(current);
      }
      current.push(token);
      appended += 1;
    }
    while (this.bytesOnDisk() > this.maxBytes && this.chunks.length > 1) this.chunks.shift();
    return { appendedTokens: appended, pausedForDisk: false };
  }

  proposeDraft(input: {
    streamId: string;
    round: number;
    contextTokens: readonly number[];
    maxDraftTokens: number;
    recentStreamHeadTokens?: number;
  }): RecallProposalDecision {
    const empty: RecallProposalDecision = {
      propose: false, draftTokens: [], band: 0, matchLength: 0, probing: false, expectedTokens: 1,
    };
    const quietUntil = this.quietUntilRoundByStream.get(input.streamId) ?? 0;
    if (input.round < quietUntil || input.contextTokens.length < RECALL_MIN_MATCH_TOKENS || input.maxDraftTokens <= 0) {
      return empty;
    }
    const flat = this.allTokensFlat();
    const maxCheck = Math.min(64, input.contextTokens.length);
    let bestMatchLen = 0, bestContinuationOffset = -1;
    const tailMin = input.contextTokens.slice(-RECALL_MIN_MATCH_TOKENS);

    for (let i = 0; i <= flat.length - RECALL_MIN_MATCH_TOKENS - 1; i += 1) {
      let minMatches = true;
      for (let k = 0; k < RECALL_MIN_MATCH_TOKENS; k += 1) {
        if (flat[i + k] !== tailMin[k]) { minMatches = false; break; }
      }
      if (!minMatches) continue;
      const endPos = i + RECALL_MIN_MATCH_TOKENS;
      let len = RECALL_MIN_MATCH_TOKENS;
      while (
        len < maxCheck &&
        endPos - 1 - len >= 0 &&
        flat[endPos - 1 - len] === input.contextTokens[input.contextTokens.length - 1 - len]
      ) {
        len += 1;
      }
      if (len >= bestMatchLen) { bestMatchLen = len; bestContinuationOffset = endPos; }
    }

    if (bestMatchLen < RECALL_MIN_MATCH_TOKENS || bestContinuationOffset < 0) return empty;
    const draftTokens = flat.slice(bestContinuationOffset, Math.min(flat.length, bestContinuationOffset + input.maxDraftTokens));
    if (draftTokens.length === 0) return empty;

    const band = recallBandIndexForMatchLength(bestMatchLen);
    const expected = expectedRecallTokens(recallBandLandingRate(this.bandState, band), draftTokens.length);
    const head = input.recentStreamHeadTokens ?? 2.0;
    let probing = false;
    if (expected <= head) {
      this.bandState.sinceLastProbe += 1;
      if (this.bandState.sinceLastProbe < this.bandState.probeEvery) {
        return { propose: false, draftTokens: [], band, matchLength: bestMatchLen, probing: false, expectedTokens: expected };
      }
      this.bandState.sinceLastProbe = 0;
      probing = true;
    }
    return { propose: true, draftTokens, band, matchLength: bestMatchLen, probing, expectedTokens: expected };
  }

  recordVerification(input: {
    streamId: string;
    round: number;
    band: 0 | 1 | 2;
    proposed: number;
    accepted: number;
    probing: boolean;
  }): void {
    observeRecallOutcome(this.bandState, input.band, input.proposed, input.accepted, input.probing);
    if (input.accepted === 0) {
      this.quietUntilRoundByStream.set(input.streamId, input.round + RECALL_QUIET_ROUNDS_AFTER_ZERO_LAND);
    }
  }

  tokenCount(): number {
    return this.chunks.reduce((sum, c) => sum + c.length, 0);
  }

  bytesOnDisk(): number {
    return this.tokenCount() * 4;
  }

  status(): RecallStatusView {
    const count = this.tokenCount();
    return {
      enabled: true,
      readOnly: this.readOnly,
      directory: this.directory,
      tokenizerIdentity: this.tokenizerIdentity,
      chunkCount: this.chunks.length,
      tokenCount: count,
      bytesInMemory: Math.max(count > 0 ? 8 * 1024 * 1024 : 0, count * 4),
      bytesOnDisk: count * 4,
      proposals: this.bandState.proposals,
      proposedTokens: this.bandState.proposedTokens,
      acceptedTokens: this.bandState.acceptedTokens,
      bandRates: [
        recallBandLandingRate(this.bandState, 0),
        recallBandLandingRate(this.bandState, 1),
        recallBandLandingRate(this.bandState, 2),
      ],
      probeEvery: this.bandState.probeEvery,
    };
  }

  clear(): { status: 200; view: RecallStatusView } | { status: 409; error: string } {
    if (this.readOnly) {
      return { status: 409, error: "Recall record is opened read-only (--recall-read-only); DELETE /v1/recall is refused." };
    }
    this.chunks = [];
    this.bandState = createInitialRecallBandState();
    this.quietUntilRoundByStream.clear();
    return { status: 200, view: this.status() };
  }
}

export function decodeWithRecallVerification(input: {
  promptTokens: readonly number[];
  maxNewTokens: number;
  targetNextToken: (prefix: readonly number[]) => number;
  recall?: EngineRecallCache;
  streamId?: string;
  draftBatchSize?: number;
}): { emittedTokens: number[]; targetRounds: number; acceptedFromRecall: number } {
  const emitted: number[] = [];
  const context = [...input.promptTokens];
  const streamId = input.streamId ?? "stream-0";
  const maxDraft = input.draftBatchSize ?? 8;
  let rounds = 0, acceptedFromRecall = 0;

  while (emitted.length < input.maxNewTokens) {
    rounds += 1;
    const remaining = input.maxNewTokens - emitted.length;
    const proposal = input.recall?.proposeDraft({
      streamId, round: rounds, contextTokens: context, maxDraftTokens: Math.min(maxDraft, remaining - 1),
    });
    if (!proposal || !proposal.propose || proposal.draftTokens.length === 0) {
      const next = input.targetNextToken(context);
      context.push(next);
      emitted.push(next);
      continue;
    }
    let accepted = 0;
    for (const candidate of proposal.draftTokens) {
      const want = input.targetNextToken(context);
      context.push(want);
      emitted.push(want);
      if (want === candidate) {
        accepted += 1;
        acceptedFromRecall += 1;
        if (emitted.length >= input.maxNewTokens) break;
      } else {
        break;
      }
    }
    if (accepted === proposal.draftTokens.length && emitted.length < input.maxNewTokens) {
      const bonus = input.targetNextToken(context);
      context.push(bonus);
      emitted.push(bonus);
    }
    input.recall?.recordVerification({
      streamId, round: rounds, band: proposal.band, proposed: proposal.draftTokens.length, accepted, probing: proposal.probing,
    });
  }
  return { emittedTokens: emitted, targetRounds: rounds, acceptedFromRecall };
}
