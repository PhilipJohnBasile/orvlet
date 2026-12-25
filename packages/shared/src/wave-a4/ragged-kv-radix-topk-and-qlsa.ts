function bounded(value: number, minimum: number, maximum = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RangeError('Value outside admitted integer bounds')
  }
  return value
}

export class RaggedKvBatch {
  #rows = new Map<string, { logicalEnd: number; writtenEnd: number }>()
  #draft: Map<string, number> | undefined
  #epoch = 0

  constructor(rows: ReadonlyMap<string, number>) {
    if (!rows.size) throw new RangeError('Empty KV batch')
    for (const [id, end] of rows) {
      if (!id) throw new TypeError('Missing KV row identity')
      this.#rows.set(id, { logicalEnd: bounded(end, 0), writtenEnd: end })
    }
  }

  begin(lengths: ReadonlyMap<string, number>) {
    if (this.#draft || !lengths.size) throw new Error('Cannot begin KV draft')
    const draft = new Map<string, number>()
    const writes = new Map<string, number>()
    for (const [id, length] of lengths) {
      const row = this.#rows.get(id)
      if (!row) throw new TypeError('Unknown KV draft row')
      bounded(length, 1, 8)
      bounded(row.logicalEnd + length, 1)
      draft.set(id, length)
      writes.set(id, row.logicalEnd)
    }
    this.#epoch = bounded(this.#epoch + 1, 1)
    this.#draft = draft
    return { epoch: this.#epoch, writes }
  }

  settle(epoch: number, accepted: ReadonlyMap<string, number>): void {
    const draft = this.#draft
    if (!draft || epoch !== this.#epoch || accepted.size !== draft.size) {
      throw new Error('Stale or incomplete KV settlement')
    }
    const updates = new Map<string, { logicalEnd: number; writtenEnd: number }>()
    for (const [id, length] of draft) {
      const row = this.#rows.get(id)
      const count = accepted.get(id)
      if (!row || count === undefined) throw new TypeError('Missing KV row result')
      updates.set(id, {
        logicalEnd: row.logicalEnd + bounded(count, 0, length),
        writtenEnd: Math.max(row.writtenEnd, row.logicalEnd + length),
      })
    }
    for (const [id, row] of updates) this.#rows.set(id, row)
    this.#draft = undefined
  }

  snapshot() {
    return new Map(Array.from(this.#rows, ([id, row]) => [id, {
      ...row, rollbackOffset: row.writtenEnd - row.logicalEnd,
    }]))
  }
}

const digits = [[0, 2047], [11, 2047], [22, 1023]] as const

export function radixFloat32TopK(scores: Float32Array, k: number): Uint32Array {
  bounded(k, 0, scores.length)
  const keys = new Uint32Array(scores.length)
  const raw = new Uint32Array(scores.buffer, scores.byteOffset, scores.length)
  for (const [index, bits] of raw.entries()) {
    if ((bits & 0x7f800000) === 0x7f800000) throw new RangeError('Non-finite sparse score')
    const normalized = bits === 0x80000000 ? 0 : bits
    // Complement the ascending key so the smallest key denotes the largest score.
    keys[index] = normalized >>> 31 ? normalized : ~(normalized ^ 0x80000000)
  }
  if (!k) return new Uint32Array()
  let rank = k - 1
  let threshold = 0
  let prefixMask = 0
  for (const [shift, mask] of [...digits].reverse()) {
    const counts = new Uint32Array(mask + 1)
    for (const key of keys) {
      if (((key & prefixMask) >>> 0) !== threshold) continue
      const digit = (key >>> shift) & mask
      counts[digit] = (counts[digit] ?? 0) + 1
    }
    for (const [digit, count] of counts.entries()) {
      if (rank < count) {
        threshold = (threshold | (digit << shift)) >>> 0
        break
      }
      rank -= count
    }
    prefixMask |= mask << shift
  }

  let selected = new Uint32Array(k)
  let scratch = new Uint32Array(k)
  const offsets = digits.map(([, mask]) => new Uint32Array(mask + 1))
  let length = 0
  let ties = rank + 1
  for (const [index, key] of keys.entries()) {
    if (key > threshold || (key === threshold && ties-- <= 0)) continue
    selected[length++] = index
    for (const [pass, [shift, mask]] of digits.entries()) {
      const counts = offsets[pass]
      if (!counts) throw new Error('Missing radix offsets')
      const digit = (key >>> shift) & mask
      counts[digit] = (counts[digit] ?? 0) + 1
    }
  }
  for (const [pass, [shift, mask]] of digits.entries()) {
    const counts = offsets[pass]
    if (!counts) throw new Error('Missing radix offsets')
    let start = 0
    for (const [digit, count] of counts.entries()) {
      counts[digit] = start
      start += count
    }
    for (const index of selected) {
      const digit = ((keys[index] ?? 0) >>> shift) & mask
      const offset = counts[digit] ?? 0
      scratch[offset] = index
      counts[digit] = offset + 1
    }
    const previous = selected
    selected = scratch
    scratch = previous
  }
  return selected
}

export function validateSparsePrefill(input: {
  kind: 'HCA' | 'MLA-DSA'
  context: number
  tile: number
  kernel: 'simdgroup_bfloat8x8'
  compression?: number
  window?: number
  topK?: number
  indexWidth?: number
  splitK: number
  zeroMask: boolean
}) {
  bounded(input.context, 1, 1_000_000)
  bounded(input.tile, 8)
  bounded(input.splitK, 1, input.context)
  if (input.kernel !== 'simdgroup_bfloat8x8' || input.tile % 8 || input.zeroMask !== true
      || !['HCA', 'MLA-DSA'].includes(input.kind)) {
    throw new TypeError('Unsupported sparse prefill kernel geometry')
  }
  if (input.kind === 'HCA') {
    if (input.compression !== 128 || input.window !== 128 || input.topK !== undefined
        || input.indexWidth !== undefined) throw new TypeError('Invalid HCA layout')
  } else if (input.indexWidth !== 128 || input.compression !== undefined || input.window !== undefined) {
    throw new TypeError('Invalid MLA-DSA index layout')
  } else {
    bounded(input.topK ?? 0, 1, Math.min(input.context, 2048))
  }
  return { ...input }
}

export function resolveDrafter(admittedDirectories: ReadonlySet<string>): 'dflash2/' | 'dspark/' | undefined {
  if (admittedDirectories.has('dflash2/')) return 'dflash2/'
  return admittedDirectories.has('dspark/') ? 'dspark/' : undefined
}

type Vector = readonly number[]
type Point = { token: number; key: Vector }
type Cluster = { centroid: Vector; tokens: readonly number[] }
type Method = 'Ward-512' | 'e-means-4096'

function squaredDistance(left: Vector, right: Vector): number {
  let distance = 0
  for (const [index, value] of left.entries()) distance += (value - (right[index] ?? NaN)) ** 2
  if (!Number.isFinite(distance)) throw new RangeError('Latent distance overflow')
  return distance
}

function validateVector(vector: Vector, dimensions: number): void {
  if (vector.length !== dimensions || dimensions < 1) throw new RangeError('Invalid latent dimensions')
  for (const value of vector) {
    if (!Number.isFinite(value)) throw new TypeError('Non-finite latent value')
  }
}

function ward(points: readonly Point[], target: number): Cluster[] {
  const clusters = points.map(({ token, key }) => ({ centroid: [...key], tokens: [token] }))
  while (clusters.length > target) {
    let cost = Infinity
    let best: [number, number] = [0, 1]
    for (const [i, left] of clusters.entries()) {
      for (let j = i + 1; j < clusters.length; j++) {
        const right = clusters[j]
        if (!right) throw new Error('Missing Ward cluster')
        const a = left.tokens.length
        const b = right.tokens.length
        const candidate = a / (a + b) * b * squaredDistance(left.centroid, right.centroid)
        if (!Number.isFinite(candidate)) throw new RangeError('Ward merge cost overflow')
        if (candidate < cost) {
          cost = candidate
          best = [i, j]
        }
      }
    }
    const [i, j] = best
    const left = clusters[i]
    const right = clusters[j]
    if (!left || !right) throw new Error('Missing Ward merge pair')
    const weight = left.tokens.length / (left.tokens.length + right.tokens.length)
    clusters[i] = {
      centroid: left.centroid.map((value, d) => value * weight + (right.centroid[d] ?? NaN) * (1 - weight)),
      tokens: left.tokens.concat(right.tokens),
    }
    clusters.splice(j, 1)
  }
  return clusters
}

function eMeans(points: readonly Point[], target: number, iterations: number): Cluster[] {
  const first = points[0]
  if (!first) throw new RangeError('Empty e-means input')
  const centroids = [[...first.key]]
  const nearest = new Float64Array(points.length).fill(Infinity)
  while (centroids.length < target) {
    const newest = centroids[centroids.length - 1]
    if (!newest) throw new Error('Missing e-means seed')
    let farthest = 0
    let seed: Point | undefined
    for (const [index, point] of points.entries()) {
      const distance = Math.min(nearest[index] ?? Infinity, squaredDistance(point.key, newest))
      nearest[index] = distance
      if (distance > farthest) {
        farthest = distance
        seed = point
      }
    }
    if (!seed) break
    centroids.push([...seed.key])
  }
  let groups: { centroid: number[]; tokens: number[] }[] = []
  for (let iteration = 0; iteration < iterations; iteration++) {
    groups = centroids.map(centroid => ({ centroid: centroid.map(() => 0), tokens: [] }))
    for (const { token, key } of points) {
      let best = 0
      let distance = Infinity
      for (const [index, centroid] of centroids.entries()) {
        const candidate = squaredDistance(key, centroid)
        if (candidate < distance) {
          best = index
          distance = candidate
        }
      }
      const group = groups[best]
      if (!group) throw new Error('Missing e-means cluster')
      group.tokens.push(token)
      const count = group.tokens.length
      for (const [d, value] of key.entries()) {
        group.centroid[d] = (group.centroid[d] ?? 0) * ((count - 1) / count) + value / count
      }
    }
    for (const [index, group] of groups.entries()) {
      if (group.tokens.length) centroids[index] = group.centroid
    }
  }
  return groups.filter(group => group.tokens.length)
}

function clusterLimit(method: Method): number {
  if (method === 'Ward-512') return 512
  if (method === 'e-means-4096') return 4096
  throw new TypeError('Unknown QLSA clustering method')
}

export function createFlashIndexer(method: Method, context: number, clusters: readonly Cluster[]) {
  bounded(context, 1, 1_000_000)
  bounded(clusters.length, 1, clusterLimit(method))
  const dimensions = clusters[0]?.centroid.length ?? 0
  const seen = new Set<number>()
  const owned = Array.from(clusters, ({ centroid, tokens }) => {
    validateVector(centroid, dimensions)
    bounded(tokens.length, 1, context)
    for (const token of tokens) {
      bounded(token, 0, context - 1)
      if (seen.has(token)) throw new TypeError('Duplicate latent token')
      seen.add(token)
    }
    return { centroid: [...centroid], tokens: [...tokens] }
  })
  return {
    route(query: Vector, topClusters: number) {
      validateVector(query, dimensions)
      bounded(topClusters, 1, owned.length)
      const ranked = owned.map(({ centroid }, index) => ({ index, distance: squaredDistance(query, centroid) }))
      ranked.sort((a, b) => a.distance - b.distance || a.index - b.index)
      const clusterIds = ranked.slice(0, topClusters).map(({ index }) => index)
      const tokens = clusterIds.flatMap(index => owned[index]?.tokens ?? [])
      return { clusterIds, tokens, pages: [...new Set(tokens.map(token => Math.floor(token / 256)))] }
    },
  }
}

export function buildQlsaIndex(
  method: Method, context: number, points: readonly Point[],
  target = Math.min(clusterLimit(method), points.length), iterations = 8,
) {
  bounded(context, 1, 1_000_000)
  bounded(points.length, 1, method === 'Ward-512' ? Math.min(context, 1024) : context)
  bounded(target, 1, Math.min(clusterLimit(method), points.length))
  bounded(iterations, 1, 100)
  const dimensions = points[0]?.key.length ?? 0
  const seen = new Set<number>()
  for (const { token, key } of points) {
    bounded(token, 0, context - 1)
    validateVector(key, dimensions)
    if (seen.has(token)) throw new TypeError('Duplicate latent token')
    seen.add(token)
  }
  return createFlashIndexer(method, context,
    method === 'Ward-512' ? ward(points, target) : eMeans(points, target, iterations))
}

export function lsaMetalSafety(input: {
  chip: string
  compilerVerified: boolean
  warBarrierVerified: boolean
  simdWidth: number
  threads: number
  maxThreads: number
  sharedBytes: number
  maxSharedBytes: number
}): { admitted: true } | { admitted: false; fallback: 'CPU'; reason: string } {
  if (!['M4', 'M5', 'Apple10', 'Apple11'].includes(input.chip)) {
    return { admitted: false, fallback: 'CPU', reason: 'Chip family requires the CPU LSA reference' }
  }
  if (input.compilerVerified !== true || input.warBarrierVerified !== true || input.simdWidth !== 32
      || !Number.isSafeInteger(input.maxThreads) || !Number.isSafeInteger(input.threads)
      || input.threads < 32 || input.threads % 32 !== 0 || input.threads > input.maxThreads
      || !Number.isSafeInteger(input.maxSharedBytes) || !Number.isSafeInteger(input.sharedBytes)
      || input.sharedBytes < 1 || input.sharedBytes > input.maxSharedBytes) {
    return { admitted: false, fallback: 'CPU', reason: 'Compiler, barrier or threadgroup geometry is unverified' }
  }
  return { admitted: true }
}
