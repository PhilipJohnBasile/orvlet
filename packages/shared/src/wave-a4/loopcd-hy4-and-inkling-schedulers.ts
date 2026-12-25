function integer(value: number, minimum: number, maximum = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RangeError('Integer outside admitted bounds')
  }
  return value
}

export function loopContrastiveLogits(
  early: readonly number[],
  final: readonly number[],
  schedule: {
    earlyLoop: number
    finalLoop: number
    maxLoops: number
    enabled: boolean
    strength: number
    maxStrength: number
    plausibility: number
    temperature: number
  },
): number[] {
  integer(schedule.maxLoops, 2)
  integer(schedule.finalLoop, 2, schedule.maxLoops)
  integer(schedule.earlyLoop, 1, schedule.finalLoop - 1)
  const { enabled, strength, maxStrength, plausibility, temperature } = schedule
  if (typeof enabled !== 'boolean' || ![strength, maxStrength, plausibility, temperature].every(Number.isFinite)
      || strength < 0 || strength > maxStrength || plausibility < 0 || plausibility > 1
      || temperature <= 0 || final.length === 0 || early.length !== final.length) {
    throw new RangeError('Invalid LoopCD request')
  }
  let maximum = -Infinity
  for (const value of final) {
    if (!Number.isFinite(value)) throw new RangeError('Non-finite final-pass logit')
    maximum = Math.max(maximum, value)
  }
  return Array.from(final, (value, index) => {
    const prior = early[index]
    if (prior === undefined || !Number.isFinite(prior)) throw new RangeError('Invalid early-pass logit')
    const contrasted = enabled ? (1 + strength) * value - strength * prior : value
    const scaled = contrasted / temperature
    if (!Number.isFinite(scaled)) throw new RangeError('LoopCD logit overflow')
    return enabled && plausibility > 0 && value - maximum < Math.log(plausibility)
      ? -Infinity
      : scaled
  })
}

interface Shard {
  id: string
  bytes: number
  sha256: string
}

interface EngramEntry {
  tokens: readonly number[]
  shard: string
  offset: number
  bytes: number
}

interface Hy4Manifest {
  quantization: 'oQ4e'
  engram: 'BF16'
  drafter: 'Lightning MTP'
  contextLimit: number
  draftWindow: number
  weights: readonly Shard[]
  engramShards: readonly Shard[]
  entries: readonly EngramEntry[]
}

function ngramKey(tokens: readonly number[]): string {
  for (const token of tokens) integer(token, 0)
  return tokens.join(',')
}

export function admitHy4Engram(manifest: Hy4Manifest, measuredDigests: ReadonlyMap<string, string>) {
  if (manifest.quantization !== 'oQ4e' || manifest.engram !== 'BF16'
      || manifest.drafter !== 'Lightning MTP' || !manifest.weights.length || !manifest.engramShards.length) {
    throw new TypeError('Invalid Hy4 artifact formats')
  }
  const contextLimit = integer(manifest.contextLimit, 200_000, 256_000)
  const draftWindow = integer(manifest.draftWindow, 1, contextLimit)
  const shardIds = new Set<string>()
  for (const shard of [...manifest.weights, ...manifest.engramShards]) {
    integer(shard.bytes, 1)
    if (!shard.id || shardIds.has(shard.id) || !/^[0-9a-f]{64}$/.test(shard.sha256)
        || measuredDigests.get(shard.id) !== shard.sha256) {
      throw new TypeError('Unverified or duplicate Hy4 shard')
    }
    shardIds.add(shard.id)
  }
  const shards = new Map(manifest.engramShards.map(shard => [shard.id, integer(shard.bytes / 2, 1) * 2]))
  const index = new Map<string, Omit<EngramEntry, 'tokens'>>()
  for (const { tokens, shard, offset, bytes } of manifest.entries) {
    integer(tokens.length, 1, contextLimit)
    integer(offset / 2, 0)
    integer(bytes / 2, 1)
    const size = shards.get(shard)
    const key = ngramKey(tokens)
    if (size === undefined || bytes > size - offset || index.has(key)) {
      throw new RangeError('Invalid or duplicate BF16 Engram block')
    }
    index.set(key, { shard, offset, bytes })
  }
  return {
    plan(contextTokens: number, draft: readonly (readonly number[])[], byteBudget: number) {
      integer(contextTokens, 0, contextLimit)
      integer(draft.length, 0, Math.min(draftWindow, contextLimit - contextTokens))
      integer(byteBudget, 0)
      const blocks: Omit<EngramEntry, 'tokens'>[] = []
      const seen = new Set<string>()
      let bytesUsed = 0
      for (const tokens of draft) {
        integer(tokens.length, 1, contextLimit)
        const block = index.get(ngramKey(tokens))
        if (!block) continue
        const key = JSON.stringify([block.shard, block.offset, block.bytes])
        if (seen.has(key) || block.bytes > byteBudget - bytesUsed) continue
        seen.add(key)
        blocks.push({ ...block })
        bytesUsed += block.bytes
      }
      return { blocks, bytesUsed }
    },
  }
}

interface InklingBatch {
  quantization: 'oQ4e'
  drafter: 'MTP' | 'DSpark'
  slots: readonly number[]
  visits: readonly { kind: 'swa' | 'global' | 'conv'; bytesPerToken: number; window?: number }[]
  umaBytes: number
  wiredLimitBytes: number
  osHeadroomBytes: number
  trunkBytes: number
  scratchBytesPerSlot: number
  experts: { total: number; activePerSlot: number; bytesPerExpert: number }
  ssd?: { residentExperts: number; bytesPerSecond: number; readLatencyMs: number }
}

export function planInklingBatch(input: InklingBatch) {
  if (input.quantization !== 'oQ4e' || !['MTP', 'DSpark'].includes(input.drafter)
      || input.visits.length !== 48 || input.slots.length === 0) {
    throw new TypeError('Invalid Inkling batch geometry')
  }
  const kinds = new Set<string>(input.visits.map(visit => visit.kind))
  if (kinds.size !== 3 || !['swa', 'global', 'conv'].every(kind => kinds.has(kind))) {
    throw new TypeError('Inkling cache requires SWA, global and convolution visits')
  }
  const slotBytes = Array.from(input.slots, context => {
    integer(context, 128_000, 256_000)
    let bytes = integer(input.scratchBytesPerSlot, 0)
    for (const visit of input.visits) {
      const tokens = visit.kind === 'global' ? context : Math.min(context, integer(visit.window ?? 0, 1))
      bytes = integer(bytes + tokens * integer(visit.bytesPerToken, 1), 1)
    }
    return bytes
  })
  const total = integer(input.experts.total, 1)
  const activePerSlot = integer(input.experts.activePerSlot, 1, total)
  const activeExperts = Math.min(total, activePerSlot * slotBytes.length)
  const bytesPerExpert = integer(input.experts.bytesPerExpert, 1)
  const residentExperts = input.ssd ? integer(input.ssd.residentExperts, 0, total) : total
  const offloadedExperts = total - residentExperts
  const coldReads = Math.min(offloadedExperts, activeExperts)
  const residentBytes = integer(residentExperts * bytesPerExpert, 0)
  const pagingBytes = integer(coldReads * bytesPerExpert, 0)
  const wiredBytes = integer(slotBytes.reduce((sum, bytes) => sum + bytes,
    integer(input.trunkBytes, 1) + residentBytes + pagingBytes), 1)
  const availableBytes = Math.min(integer(input.wiredLimitBytes, 1),
    integer(input.umaBytes, 1) - integer(input.osHeadroomBytes, 0))
  if (wiredBytes > availableBytes) throw new RangeError('Inkling batch exceeds available wired memory')
  let coldReadLatencyMs = 0
  if (input.ssd) {
    const { bytesPerSecond, readLatencyMs } = input.ssd
    if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0
        || !Number.isFinite(readLatencyMs) || readLatencyMs < 0) {
      throw new RangeError('Invalid SSD latency model')
    }
    coldReadLatencyMs = coldReads * readLatencyMs + pagingBytes / bytesPerSecond * 1000
    if (!Number.isFinite(coldReadLatencyMs)) throw new RangeError('SSD latency overflow')
  }
  return { slotBytes, wiredBytes, activeExperts, residentExperts, residentBytes, offloadedExperts,
    pagingBytes, coldReads, coldReadLatencyMs }
}
