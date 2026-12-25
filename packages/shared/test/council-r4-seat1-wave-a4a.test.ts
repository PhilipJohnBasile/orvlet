import assert from 'node:assert/strict'
import test from 'node:test'
import {
  admitHy4Engram, loopContrastiveLogits, planInklingBatch,
} from '../src/wave-a4/loopcd-hy4-and-inkling-schedulers'
import {
  buildQlsaIndex, createFlashIndexer, lsaMetalSafety, radixFloat32TopK, RaggedKvBatch,
  resolveDrafter, validateSparsePrefill,
} from '../src/wave-a4/ragged-kv-radix-topk-and-qlsa'
import {
  createJsonForcedSpan, packPle, planDecodeArena, unpackPle, validateDSpine, warmMetallibCacheKey,
} from '../src/wave-a4/grammar-specdec-dspine-and-arena'

test('LoopCD contrasts final and early logits, masks against the final pass, and rejects invalid input', () => {
  const options = {
    earlyLoop: 1, finalLoop: 3, maxLoops: 3, enabled: true, strength: 0.5,
    maxStrength: 0.5, plausibility: Math.exp(-2), temperature: 2,
  }
  assert.deepEqual(loopContrastiveLogits([2, 0, -99], [4, 2, 1], options), [2.5, 1.5, -Infinity])
  assert.deepEqual(loopContrastiveLogits([2, 0, -99], [4, 2, 1], { ...options, enabled: false }), [2, 1, 0.5])
  assert.throws(() => loopContrastiveLogits([0], [0], { ...options, earlyLoop: 3 }), RangeError)
  assert.throws(() => loopContrastiveLogits([0], [0], { ...options, finalLoop: 4 }), RangeError)
  assert.throws(() => loopContrastiveLogits([0], [0], { ...options, strength: 1 }), RangeError)
  assert.throws(() => loopContrastiveLogits([NaN], [0], options), RangeError)
  assert.throws(() => loopContrastiveLogits([0], [Number.MAX_VALUE], options), RangeError)
  assert.throws(() => loopContrastiveLogits([0], [0], { ...options, temperature: 0 }), RangeError)
})

test('Hy4 admission binds digests, BF16 blocks, and draft-window and SSD limits', () => {
  const sha256 = 'a'.repeat(64)
  const manifest = {
    quantization: 'oQ4e', engram: 'BF16', drafter: 'Lightning MTP',
    contextLimit: 200_000, draftWindow: 4,
    weights: [{ id: 'model', bytes: 17, sha256 }],
    engramShards: [{ id: 'engram', bytes: 64, sha256 }],
    entries: [
      { tokens: [1, 2], shard: 'engram', offset: 0, bytes: 32 },
      { tokens: [2, 3], shard: 'engram', offset: 0, bytes: 32 },
      { tokens: [3, 4], shard: 'engram', offset: 62, bytes: 2 },
    ],
  } as const
  const digests = new Map([['model', sha256], ['engram', sha256]])
  const index = admitHy4Engram(manifest, digests)
  assert.deepEqual(index.plan(199_996, [[1, 2], [2, 3], [5], [3, 4]], 34), {
    blocks: [{ shard: 'engram', offset: 0, bytes: 32 }, { shard: 'engram', offset: 62, bytes: 2 }],
    bytesUsed: 34,
  })
  assert.deepEqual(index.plan(0, [[1, 2], [3, 4]], 2), {
    blocks: [{ shard: 'engram', offset: 62, bytes: 2 }], bytesUsed: 2,
  })
  assert.throws(() => index.plan(199_999, [[1], [2]], 34), RangeError)
  assert.throws(() => index.plan(0, [[1], [2], [3], [4], [5]], 34), RangeError)
  assert.throws(() => admitHy4Engram(manifest, new Map([['model', sha256]])), TypeError)
  assert.throws(() => admitHy4Engram({ ...manifest, contextLimit: 256_001 }, digests), RangeError)
  assert.throws(() => admitHy4Engram({ ...manifest, entries: [
    { tokens: [1], shard: 'engram', offset: 62, bytes: 4 },
  ] }, digests), RangeError)
})

test('Inkling prices 48 cache visits, concurrent slots and SSD expert residency', () => {
  const visits = Array.from({ length: 16 }, () => [
    { kind: 'global', bytesPerToken: 2 },
    { kind: 'swa', bytesPerToken: 2, window: 128 },
    { kind: 'conv', bytesPerToken: 2, window: 4 },
  ] as const).flat()
  const config = {
    quantization: 'oQ4e', drafter: 'DSpark', slots: [128_000, 256_000], visits,
    umaBytes: 15_000_000, wiredLimitBytes: 14_000_000, osHeadroomBytes: 2_000_000,
    trunkBytes: 100, scratchBytesPerSlot: 10,
    experts: { total: 16, activePerSlot: 2, bytesPerExpert: 100 },
  } as const
  const all = planInklingBatch(config)
  assert.deepEqual(all.slotBytes, [4_100_234, 8_196_234])
  assert.equal(all.residentExperts, 16)
  assert.equal(all.pagingBytes, 0)
  const paged = planInklingBatch({ ...config, ssd: { residentExperts: 3, bytesPerSecond: 1000, readLatencyMs: 2 } })
  assert.equal(paged.offloadedExperts, 13)
  assert.equal(paged.activeExperts, 4)
  assert.equal(paged.pagingBytes, 400)
  assert.equal(paged.coldReadLatencyMs, 408)
  assert.equal(all.wiredBytes - paged.wiredBytes, 900)
  assert.throws(() => planInklingBatch({ ...config, osHeadroomBytes: 3_000_000 }), RangeError)
  assert.throws(() => planInklingBatch({ ...config, slots: [127_999] }), RangeError)
  assert.throws(() => planInklingBatch({ ...config, slots: [256_001] }), RangeError)
  assert.throws(() => planInklingBatch({ ...config, visits: visits.slice(1) }), TypeError)
})

test('ragged KV settling is atomic, row-specific, and epoch-scoped', () => {
  const batch = new RaggedKvBatch(new Map([['left', 100], ['right', 20], ['idle', 9]]))
  const first = batch.begin(new Map([['left', 8], ['right', 6]]))
  assert.deepEqual(first.writes, new Map([['left', 100], ['right', 20]]))
  const before = batch.snapshot()
  assert.throws(() => batch.begin(new Map([['left', 1]])))
  assert.throws(() => batch.settle(first.epoch, new Map([['left', 2], ['right', 7]])), RangeError)
  assert.deepEqual(batch.snapshot(), before)
  batch.settle(first.epoch, new Map([['left', 0], ['right', 6]]))
  assert.deepEqual(batch.snapshot(), new Map([
    ['left', { logicalEnd: 100, writtenEnd: 108, rollbackOffset: 8 }],
    ['right', { logicalEnd: 26, writtenEnd: 26, rollbackOffset: 0 }],
    ['idle', { logicalEnd: 9, writtenEnd: 9, rollbackOffset: 0 }],
  ]))
  const second = batch.begin(new Map([['left', 1]]))
  assert.equal(second.writes.get('left'), 100)
  assert.throws(() => batch.settle(first.epoch, new Map([['left', 1]])))
  batch.settle(second.epoch, new Map([['left', 1]]))
  assert.equal(batch.snapshot().get('left')?.rollbackOffset, 7)
  assert.throws(() => batch.begin(new Map([['right', 9]])), RangeError)
})

test('radix top-k exactly matches stable float32 sorting across ties, signs, and exponent ranges', () => {
  let seed = 7621
  const bits = new Uint32Array(12_000)
  for (let index = 0; index < bits.length; index++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    bits[index] = (seed & 0x7f800000) === 0x7f800000 ? 0 : seed
  }
  bits.set([0x80000000, 0, 0x80000001, 1, 0x7f7fffff, 0xff7fffff, 0x7f7fffff, 0])
  const scores = new Float32Array(bits.buffer, 4, bits.length - 1)
  const reference = Array.from(scores, (score, index) => ({ score, index }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
  for (const k of [0, 1, 4, 1024, 6000, scores.length]) {
    assert.deepEqual(radixFloat32TopK(scores, k), Uint32Array.from(reference.slice(0, k), row => row.index))
  }
  assert.deepEqual(radixFloat32TopK(Float32Array.of(-0, 0, -0, 0), 2), Uint32Array.of(0, 1))
  assert.throws(() => radixFloat32TopK(Float32Array.of(Infinity), 0), RangeError)
  assert.throws(() => radixFloat32TopK(Float32Array.of(NaN), 1), RangeError)
  assert.throws(() => radixFloat32TopK(scores, scores.length + 1), RangeError)
})

test('sparse prefill geometry and admitted drafter precedence fail closed', () => {
  const common = { context: 100_000, tile: 64, kernel: 'simdgroup_bfloat8x8', splitK: 8, zeroMask: true } as const
  const hca = { ...common, kind: 'HCA', compression: 128, window: 128 } as const
  const dsa = { ...common, kind: 'MLA-DSA', indexWidth: 128, topK: 2048 } as const
  assert.deepEqual(validateSparsePrefill(hca), hca)
  assert.deepEqual(validateSparsePrefill(dsa), dsa)
  assert.throws(() => validateSparsePrefill({ ...hca, compression: 64 }), TypeError)
  assert.throws(() => validateSparsePrefill({ ...dsa, topK: 2049 }), RangeError)
  assert.throws(() => validateSparsePrefill({ ...dsa, zeroMask: false }), TypeError)
  assert.equal(resolveDrafter(new Set(['dspark/', 'dflash2/'])), 'dflash2/')
  assert.equal(resolveDrafter(new Set(['dspark/'])), 'dspark/')
  assert.equal(resolveDrafter(new Set(['dflash2/manifest.json'])), undefined)
})

test('QLSA Ward and e-means retrieve each planted group across million-token offsets', () => {
  const points = [
    { token: 0, key: [0, 0] }, { token: 256, key: [1, 1] },
    { token: 500_000, key: [100, 100] }, { token: 999_998, key: [200, 200] },
    { token: 500_256, key: [101, 101] }, { token: 999_999, key: [201, 201] },
  ]
  for (const method of ['Ward-512', 'e-means-4096'] as const) {
    const index = buildQlsaIndex(method, 1_000_000, points, 3)
    const route = index.route.bind(index)
    for (const [coordinate, expected] of [[0, [0, 256]], [100, [500_000, 500_256]],
      [200, [999_998, 999_999]]] as const) {
      const result = route([coordinate, coordinate], 1)
      assert.deepEqual(result.tokens, expected)
      assert.deepEqual(result.pages, [...new Set(expected.map(token => Math.floor(token / 256)))])
    }
    assert.throws(() => route([NaN, 0], 1), TypeError)
  }
  const tokens = [999_999]
  const sidecar = createFlashIndexer('Ward-512', 1_000_000, [{ centroid: [1], tokens }])
  tokens[0] = 0
  assert.deepEqual(sidecar.route([1], 1).tokens, [999_999])
  assert.throws(() => createFlashIndexer('Ward-512', 1, [{ centroid: [1], tokens: [0, 0] }]), RangeError)
  assert.throws(() => buildQlsaIndex('Ward-512', 1_000_000, points, 7), RangeError)
})

test('FlashIndexer routes a full million-token sidecar to its matching page', () => {
  const width = 256
  const context = 1_000_000
  const clusters = Array.from({ length: Math.ceil(context / width) }, (_, cluster) => ({
    centroid: [cluster],
    tokens: Array.from({ length: Math.min(width, context - cluster * width) },
      (_, offset) => cluster * width + offset),
  }))
  const index = createFlashIndexer('e-means-4096', context, clusters)
  const result = index.route([3906], 1)
  assert.deepEqual(result.pages, [3906])
  assert.deepEqual(result.tokens, clusters[3906]?.tokens)
})

test('LSA capability admission requires chip, compiler, barrier and resource validation', () => {
  const descriptor = {
    chip: 'M4', compilerVerified: true, warBarrierVerified: true,
    simdWidth: 32, threads: 128, maxThreads: 128, sharedBytes: 8192, maxSharedBytes: 8192,
  }
  for (const chip of ['M1', 'M2', 'M3', 'M6']) {
    assert.equal(lsaMetalSafety({ ...descriptor, chip }).admitted, false)
  }
  assert.deepEqual(lsaMetalSafety(descriptor), { admitted: true })
  assert.deepEqual(lsaMetalSafety({ ...descriptor, chip: 'M5' }), { admitted: true })
  assert.deepEqual(lsaMetalSafety({ ...descriptor, chip: 'Apple11' }), { admitted: true })
  for (const options of [{ warBarrierVerified: false }, { compilerVerified: false }, { simdWidth: 16 },
    { threads: 129 }, { sharedBytes: 8193 }]) {
    const result = lsaMetalSafety({ ...descriptor, ...options })
    assert.equal(result.admitted, false)
    if (!result.admitted) assert.equal(result.fallback, 'CPU')
  }
})

test('grammar advances shared literals and stops at enum, optional and open-scalar branches', () => {
  const span = createJsonForcedSpan({
    kind: 'object',
    fields: [
      { key: 'tool', value: { kind: 'enum', values: ['read', 'ready'] } },
      { key: 'arguments', value: { kind: 'object', fields: [{ key: 'path', value: { kind: 'string' } }] } },
      { key: 'audit', optional: true, value: { kind: 'boolean' } },
    ],
  })
  assert.equal(span(''), '{"tool":"read')
  assert.equal(span('{"tool":"ready'), '","arguments":{"path":"')
  const prefix = '{"tool":"read","arguments":{"path":"'
  const value = ' folder\\\\file"'
  const completed = new Map([[prefix.length, prefix.length + value.length]])
  assert.equal(span(prefix + value, completed), '}')
  assert.equal(span(prefix + value + '}', completed), '')
  assert.equal(span(prefix + value + '},"audit":t', completed), 'rue}')
  assert.throws(() => span('{"invalid'), TypeError)
  assert.throws(() => span(prefix + '42', new Map([[prefix.length, prefix.length + 2]])), SyntaxError)
  assert.throws(() => createJsonForcedSpan({ kind: 'enum', values: [Infinity] }), TypeError)
  assert.equal(createJsonForcedSpan({ kind: 'object', fields: [] })(''), '{}')
})

test('DSpine bounds include verifier bonus positions', () => {
  for (const batchWidth of [2, 16]) {
    const descriptor = { backend: 'DSpine', batchWidth, draftTokens: batchWidth - 1, verifyPositions: batchWidth } as const
    assert.deepEqual(validateDSpine(descriptor), descriptor)
    assert.throws(() => validateDSpine({ ...descriptor, verifyPositions: batchWidth - 1 }), RangeError)
    assert.throws(() => validateDSpine({ ...descriptor, draftTokens: batchWidth }), RangeError)
  }
  for (const batchWidth of [1, 17]) {
    assert.throws(() => validateDSpine({ backend: 'DSpine', batchWidth, draftTokens: 1, verifyPositions: 2 }), RangeError)
  }
})

test('VQ2/VQ4 PLE packs exact low-bit-first indices and enforces reconstruction bounds', () => {
  const codebook = [[0], [1], [2], [3]]
  assert.deepEqual(packPle(2, codebook, [0, 1, 2, 3, 1], [[0], [1], [2], [3], [1]], 0),
    Uint8Array.of(0xe4, 1))
  assert.deepEqual(packPle(4, codebook, [2, 3, 1], [[2.125], [3], [1]], 0.125), Uint8Array.of(0x32, 1))
  assert.deepEqual(unpackPle(4, codebook, Uint8Array.of(0x32, 1), 3),
    { indices: [2, 3, 1], vectors: [[2], [3], [1]] })
  assert.deepEqual(unpackPle(2, codebook, Uint8Array.of(0xe4, 1), 5).indices, [0, 1, 2, 3, 1])
  assert.throws(() => packPle(2, codebook, [1], [[1.25]], 0.125), RangeError)
  assert.throws(() => unpackPle(4, codebook, Uint8Array.of(4), 1), RangeError)
  assert.throws(() => unpackPle(2, codebook, Uint8Array.of(5), 1), RangeError)
})

test('arena reuses allocation and cache keys bind every compiler input', async () => {
  const regions = [{ name: 'logits', bytes: 7, alignment: 8 }, { name: 'verify', bytes: 5, alignment: 16 }]
  const plan = planDecodeArena(regions, 21)
  assert.equal(plan.capacity, 21)
  const arena = plan.create()
  assert.equal(arena.view('verify').byteOffset, 16)
  assert.equal(arena.view('verify').buffer, arena.view('logits').buffer)
  arena.view('verify')[0] = 42
  for (let step = 0; step < 10; step++) assert.equal(arena.view('verify'), arena.view('verify'))
  assert.equal(arena.view('verify')[0], 42)
  assert.equal(plan.create().view('verify')[0], 0)
  assert.throws(() => planDecodeArena(regions, 20), RangeError)
  assert.throws(() => planDecodeArena([{ name: 'bad', bytes: 1, alignment: 3 }], 21), TypeError)
  const cache = { chip: 'M5', macOS: '26.1', metal: '4.0', compilerFlags: ['-I', 'kernels'], kernelSha256: 'a'.repeat(64) }
  const key = await warmMetallibCacheKey(cache)
  assert.match(key, /^[0-9a-f]{64}$/)
  assert.equal(await warmMetallibCacheKey({ ...cache }), key)
  for (const change of [
    { chip: 'M4' }, { macOS: '26.2' }, { metal: '4.1' },
    { compilerFlags: ['kernels', '-I'] }, { kernelSha256: 'b'.repeat(64) },
  ]) assert.notEqual(await warmMetallibCacheKey({ ...cache, ...change }), key)
  await assert.rejects(warmMetallibCacheKey({ ...cache, kernelSha256: 'invalid' }), TypeError)
})
