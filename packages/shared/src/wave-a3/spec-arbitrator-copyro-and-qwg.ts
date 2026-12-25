function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason);
}

/** Random123 Philox4x32-10, little-endian word order. */
export function philox(counter: bigint, key: bigint): number[] {
  check(
    counter >= 0n && counter < 1n << 128n && key >= 0n && key < 1n << 64n,
    "Invalid Philox address",
  );
  const mask = 0xffffffffn;
  let a = counter & mask;
  let b = (counter >> 32n) & mask;
  let c = (counter >> 64n) & mask;
  let d = counter >> 96n;
  let k0 = key & mask;
  let k1 = key >> 32n;
  for (let round = 0; round < 10; round++) {
    const left = a * 0xd2511f53n;
    const right = c * 0xcd9e8d57n;
    [a, b, c, d] = [(right >> 32n) ^ b ^ k0, right & mask, (left >> 32n) ^ d ^ k1, left & mask];
    k0 = (k0 + 0x9e3779b9n) & mask;
    k1 = (k1 + 0xbb67ae85n) & mask;
  }
  return [a, b, c, d].map(Number);
}

export function randomStream(seed: bigint, counter = 0n) {
  let block: number[] = [];
  let index = 0;
  return () => {
    if (index === block.length) {
      block = philox(counter++, seed);
      index = 0;
    }
    return (block[index++]! + 0.5) / 4294967296;
  };
}

type Distribution = readonly number[];
export interface Proposal {
  token: number;
  /** Omit only for a deterministic proposal (unit mass at token). */
  distribution?: Distribution;
}

function validate(row: Distribution, width: number) {
  check(row.length === width && width > 0, "Inconsistent vocabulary");
  let total = 0;
  for (const value of row) {
    check(Number.isFinite(value) && value >= 0, "Invalid probability");
    total += value;
  }
  check(Math.abs(total - 1) < 1e-10, "Unnormalized probabilities");
}

function draw(weights: Distribution, random: () => number) {
  let sum = 0;
  for (const w of weights) sum += w;
  check(sum > 0, "Empty residual");
  const threshold = random() * sum;
  let cumulative = 0;
  let last = -1;
  for (let i = 0; i < weights.length; i++) {
    cumulative += weights[i]!;
    if (weights[i]! > 0) last = i;
    if (threshold < cumulative) return i;
  }
  return last;
}

function best(row: Distribution) {
  let index = 0;
  for (let i = 1; i < row.length; i++) if (row[i]! > row[index]!) index = i;
  return index;
}

/** Rows are conditioned on the complete proposed prefix and already temperature/top-k/top-p filtered. */
export function verifyBatch(
  draft: readonly Proposal[],
  target: readonly Distribution[],
  greedy: boolean,
  random: () => number,
) {
  check(target.length === draft.length + 1, "Expected one bonus row");
  const width = target[0]!.length;
  for (const row of target) validate(row, width);
  for (const { token, distribution } of draft) {
    check(Number.isSafeInteger(token) && token >= 0 && token < width, "Invalid proposed token");
    if (distribution !== undefined) {
      validate(distribution, width);
      check(distribution[token]! > 0, "Impossible proposal");
    }
  }
  const tokens: number[] = [];
  for (const [i, { token, distribution }] of draft.entries()) {
    const p = target[i]!;
    const q = distribution?.[token] ?? 1;
    if (greedy ? token === best(p) : random() < Math.min(1, p[token]! / q)) {
      tokens.push(token);
      continue;
    }
    const residual = greedy
      ? best(p)
      : draw(
          p.map((v, j) => Math.max(0, v - (distribution?.[j] ?? Number(j === token)))),
          random,
        );
    tokens.push(residual);
    return { tokens, examined: i + 1, accepted: i, bonus: false };
  }
  const bonus = target[draft.length]!;
  tokens.push(greedy ? best(bonus) : draw(bonus, random));
  return { tokens, examined: draft.length, accepted: draft.length, bonus: true };
}

export function copySuffix(history: readonly number[], ngram = 4, limit = 24): Proposal[] {
  check(
    Number.isSafeInteger(ngram) &&
      ngram > 0 &&
      Number.isInteger(limit) &&
      limit >= 15 &&
      limit <= 24,
    "Invalid suffix settings",
  );
  const suffix = history.length - ngram;
  if (suffix < ngram + 15) return [];
  // Roll a polynomial hash backwards. Confirm every hit against the exact suffix.
  const base = 257;
  let highest = 1;
  let needle = 0;
  let window = 0;
  const first = suffix - 15 - ngram;
  for (let i = ngram - 1; i >= 0; i--) {
    needle = (Math.imul(needle, base) + history[suffix + i]!) >>> 0;
    window = (Math.imul(window, base) + history[first + i]!) >>> 0;
    if (i > 0) highest = Math.imul(highest, base);
  }
  for (let pos = first; pos >= 0; pos--) {
    if (needle === window) {
      let matched = 0;
      while (matched < ngram && history[pos + matched] === history[suffix + matched]) matched++;
      if (matched === ngram)
        return history
          .slice(pos + ngram, Math.min(pos + ngram + limit, suffix))
          .map((token) => ({ token }));
    }
    if (pos > 0) {
      const outgoing = Math.imul(history[pos + ngram - 1]!, highest);
      window = (Math.imul(window - outgoing, base) + history[pos - 1]!) >>> 0;
    }
  }
  return [];
}

export function allowKvQuantization(denseKVAttention: unknown, mode: string) {
  return mode === "none" || (denseKVAttention === false && ["affine", "TurboQuant"].includes(mode));
}

export function defaultMtpDepth(model: string) {
  return model === "DeepSeek-V4.1" ? 5 : undefined;
}

const priority = ["grammar", "CoPyro", "DFlash2", "DSpark", "MTP"] as const;
type Source = (typeof priority)[number];
type Candidates = Partial<Record<Source, readonly Proposal[]>>;
interface Counts {
  rounds: number;
  proposed: number;
  examined: number;
  accepted: number;
  resume: number;
}

export class SpecArbitrator {
  private counts = new Map<Source, Counts>();
  private round = 0;
  private cursor: number;
  private random: () => number;

  constructor(seed: bigint, cursor = 0) {
    check(Number.isSafeInteger(cursor) && cursor >= 0, "Invalid cursor");
    this.cursor = cursor;
    this.random = randomStream(seed);
  }

  step(
    cursor: number,
    candidates: Candidates,
    targetRows: (draft: readonly Proposal[]) => readonly Distribution[],
    greedy = false,
  ) {
    check(cursor === this.cursor, "Stale verification cursor");
    const source = priority.find(
      (s) => candidates[s]?.length && this.round >= (this.counts.get(s)?.resume ?? 0),
    );
    const draft = source ? candidates[source]! : [];
    if (source === "CoPyro") check(draft.length >= 15 && draft.length <= 24, "Invalid copy span");
    if (source === "grammar" || source === "CoPyro")
      check(
        draft.every((p) => p.distribution === undefined),
        "Expected verbatim proposal",
      );
    if (source && source !== "grammar" && source !== "CoPyro" && !greedy) {
      check(
        draft.every((p) => p.distribution !== undefined),
        "Missing sampled neural distribution",
      );
    }
    const result = verifyBatch(draft, targetRows(draft), greedy, this.random);
    if (source) {
      const old = this.counts.get(source) ?? {
        rounds: 0,
        proposed: 0,
        examined: 0,
        accepted: 0,
        resume: 0,
      };
      this.counts.set(source, {
        rounds: old.rounds + 1,
        proposed: old.proposed + draft.length,
        examined: old.examined + result.examined,
        accepted: old.accepted + result.accepted,
        resume: this.round + (result.accepted * 2 < result.examined ? 3 : 1),
      });
    }
    this.round++;
    this.cursor += result.tokens.length;
    return { ...result, source: source ?? "target", cursor: this.cursor };
  }

  telemetry() {
    return Object.fromEntries(
      Array.from(this.counts, ([source, counts]) => [source, { ...counts }]),
    );
  }
}

export function admitShvq(manifest: unknown) {
  check(typeof manifest === "object" && manifest !== null, "Invalid SHVQ manifest");
  const m = manifest as Record<string, unknown>;
  check(m.experts === "SHVQ15_G64" || m.experts === "SHVQ3_G64", "Unsupported expert format");
  for (const role of ["dense", "attention", "head"]) {
    check(m[role] === "HQ8_G32" || m[role] === "HQ4_G32", "Unsupported trunk format");
  }
  return { experts: m.experts, groupSize: 64, trunkGroupSize: 32 };
}

export function discoverQwg(endpoint: string, health: unknown) {
  check(
    /^https?:\/\/(?:127\.0\.0\.1|\[::1\])(?::[0-9]+)?\/?$/u.test(endpoint),
    "Expected explicit loopback origin",
  );
  const url = new URL(endpoint);
  check(typeof health === "object" && health !== null, "Invalid health response");
  const h = health as Record<string, unknown>;
  check(
    h.provider === "qwg" &&
      h.status === "ok" &&
      Array.isArray(h.protocols) &&
      h.protocols.length &&
      h.protocols.every((p) => p === "openai" || p === "anthropic"),
    "Incompatible qwg service",
  );
  return { origin: url.origin, protocols: [...new Set(h.protocols as string[])] };
}
