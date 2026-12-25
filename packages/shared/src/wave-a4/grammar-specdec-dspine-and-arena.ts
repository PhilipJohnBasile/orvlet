export type JsonGrammar =
  | { kind: 'object'; fields: readonly { key: string; value: JsonGrammar; optional?: boolean }[] }
  | { kind: 'enum'; values: readonly (string | number | boolean | null)[] }
  | { kind: 'string' | 'number' | 'boolean' | 'null' }

interface State {
  edges: { to: State; char?: string; scalar?: 'string' | 'number' }[]
}

function state(): State {
  return { edges: [] }
}

function literal(from: State, value: string, to: State): void {
  for (const char of value) {
    const next = state()
    from.edges.push({ char, to: next })
    from = next
  }
  from.edges.push({ to })
}

function compile(schema: JsonGrammar, from: State, to: State, depth = 0): void {
  if (depth > 64) throw new RangeError('JSON grammar nesting exceeds the reference limit')
  switch (schema.kind) {
    case 'object': {
      const empty = state()
      let branch = { empty, populated: state() }
      literal(from, '{', empty)
      const keys = new Set<string>()
      for (const field of schema.fields) {
        if (typeof field.key !== 'string' || keys.has(field.key)
            || (field.optional !== undefined && typeof field.optional !== 'boolean')) {
          throw new TypeError('Invalid or duplicate JSON field')
        }
        keys.add(field.key)
        const value = state()
        const next = { empty: state(), populated: state() }
        const key = JSON.stringify(field.key) + ':'
        literal(branch.empty, key, value)
        literal(branch.populated, ',' + key, value)
        compile(field.value, value, next.populated, depth + 1)
        if (field.optional) {
          branch.empty.edges.push({ to: next.empty })
          branch.populated.edges.push({ to: next.populated })
        }
        branch = next
      }
      literal(branch.empty, '}', to)
      literal(branch.populated, '}', to)
      break
    }
    case 'enum':
      if (!schema.values.length) throw new TypeError('Empty JSON enum')
      for (const value of schema.values) {
        if (value !== null && typeof value !== 'string' && typeof value !== 'boolean'
            && !(typeof value === 'number' && Number.isFinite(value))) {
          throw new TypeError('Invalid JSON enum value')
        }
        literal(from, JSON.stringify(value), to)
      }
      break
    case 'boolean':
      literal(from, 'true', to)
      literal(from, 'false', to)
      break
    case 'null':
      literal(from, 'null', to)
      break
    case 'string': {
      const body = state()
      literal(from, '"', body)
      body.edges.push({ scalar: 'string', to })
      break
    }
    case 'number':
      from.edges.push({ scalar: 'number', to })
      break
    default:
      throw new TypeError('Unknown JSON grammar rule')
  }
}

function closure(states: Iterable<State>): Set<State> {
  const visited = new Set(states)
  for (const current of visited) {
    for (const edge of current.edges) {
      if (edge.char === undefined && edge.scalar === undefined) visited.add(edge.to)
    }
  }
  return visited
}

export function createJsonForcedSpan(schema: JsonGrammar) {
  const initial = state()
  const end = state()
  compile(schema, initial, end)
  return (prefix: string, completedScalars: ReadonlyMap<number, number> = new Map()): string => {
    let active = closure([initial])
    let offset = 0
    const consumed = new Set<number>()
    while (offset < prefix.length) {
      const valueEnd = completedScalars.get(offset)
      const next: State[] = []
      const code = prefix.codePointAt(offset)
      const char = code === undefined ? '' : String.fromCodePoint(code)
      if (valueEnd !== undefined) {
        if (!Number.isSafeInteger(valueEnd) || valueEnd <= offset || valueEnd > prefix.length) {
          throw new RangeError('Invalid completed JSON scalar boundary')
        }
        const raw = prefix.slice(offset, valueEnd)
        for (const node of active) {
          for (const edge of node.edges) {
            if (edge.scalar === undefined) continue
            const source = edge.scalar === 'string' ? '"' + raw : raw
            if (source.trim() !== source) throw new TypeError('Scalar must omit surrounding whitespace')
            const parsed: unknown = JSON.parse(source)
            if (typeof parsed === 'number' && !Number.isFinite(parsed)) {
              throw new RangeError('Non-finite JSON scalar')
            }
            if (edge.scalar === typeof parsed) next.push(edge.to)
          }
        }
        consumed.add(offset)
        offset = valueEnd
      } else {
        for (const node of active) {
          for (const edge of node.edges) {
            if (edge.char === char) next.push(edge.to)
          }
        }
        offset += char.length
      }
      if (!next.length) throw new TypeError('Prefix or scalar boundary does not match JSON grammar')
      active = closure(next)
    }
    if (consumed.size !== completedScalars.size) throw new TypeError('Unused JSON scalar boundary')
    const span: string[] = []
    while (!active.has(end)) {
      let forced: string | undefined
      const next: State[] = []
      for (const node of active) {
        for (const edge of node.edges) {
          if (edge.scalar !== undefined) return span.join('')
          if (edge.char === undefined) continue
          if (forced !== undefined && edge.char !== forced) return span.join('')
          forced = edge.char
          next.push(edge.to)
        }
      }
      if (forced === undefined) break
      span.push(forced)
      active = closure(next)
    }
    return span.join('')
  }
}

function integer(value: number, minimum: number, maximum = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RangeError('Value outside admitted integer bounds')
  }
  return value
}

export function validateDSpine(input: {
  backend: 'DSpine'; batchWidth: number; draftTokens: number; verifyPositions: number
}) {
  if (input.backend !== 'DSpine') throw new TypeError('Unknown speculative backend')
  integer(input.batchWidth, 2, 16)
  integer(input.draftTokens, 1, input.batchWidth - 1)
  if (input.verifyPositions !== input.draftTokens + 1) {
    throw new RangeError('DSpine verification must include the target bonus position')
  }
  return { ...input }
}

type VqBits = 2 | 4
type Embedding = readonly number[]

function codebookWidth(bits: VqBits, codebook: readonly Embedding[]): number {
  if (bits !== 2 && bits !== 4) throw new TypeError('Invalid PLE bit width')
  integer(codebook.length, 1, 1 << bits)
  const width = integer(codebook[0]?.length ?? 0, 1)
  for (const vector of codebook) {
    if (vector.length !== width || !Array.from(vector).every(Number.isFinite)) {
      throw new TypeError('Invalid PLE codebook vector')
    }
  }
  return width
}

export function packPle(
  bits: VqBits, codebook: readonly Embedding[], indices: readonly number[],
  originals: readonly Embedding[], tolerance: number,
): Uint8Array {
  const width = codebookWidth(bits, codebook)
  if (!Number.isFinite(tolerance) || tolerance < 0 || originals.length !== indices.length) {
    throw new RangeError('Invalid PLE reconstruction contract')
  }
  const perByte = 8 / bits
  const packed = new Uint8Array(Math.ceil(indices.length / perByte))
  for (const [position, index] of indices.entries()) {
    const vector = codebook[integer(index, 0, codebook.length - 1)]
    const original = originals[position]
    if (!vector || original?.length !== width) throw new TypeError('Invalid PLE embedding geometry')
    for (const [dimension, element] of original.entries()) {
      const error = Math.abs(element - (vector[dimension] ?? NaN))
      if (!Number.isFinite(error) || error > tolerance) throw new RangeError('PLE reconstruction exceeds tolerance')
    }
    const byte = Math.floor(position / perByte)
    packed[byte] = (packed[byte] ?? 0) | (index << ((position % perByte) * bits))
  }
  return packed
}

export function unpackPle(bits: VqBits, codebook: readonly Embedding[], packed: Uint8Array, count: number) {
  codebookWidth(bits, codebook)
  integer(count, 0)
  const perByte = 8 / bits
  const spare = count % perByte
  if (packed.length !== Math.ceil(count / perByte)
      || (spare !== 0 && ((packed[packed.length - 1] ?? 0) >>> (spare * bits)) !== 0)) {
    throw new RangeError('Noncanonical PLE packed bytes')
  }
  const indices: number[] = []
  const vectors: number[][] = []
  for (let position = 0; position < count; position++) {
    const byte = packed[Math.floor(position / perByte)] ?? 0
    const index = (byte >>> ((position % perByte) * bits)) & ((1 << bits) - 1)
    const vector = codebook[index]
    if (!vector) throw new RangeError('PLE index exceeds codebook')
    indices.push(index)
    vectors.push([...vector])
  }
  return { indices, vectors }
}

export function planDecodeArena(regions: readonly { name: string; bytes: number; alignment: number }[], budget: number) {
  integer(budget, 0)
  const offsets = new Map<string, { offset: number; bytes: number }>()
  let capacity = 0
  for (const { name, bytes, alignment } of regions) {
    integer(bytes, 1)
    integer(alignment, 1, 2 ** 30)
    if (!name || offsets.has(name) || (alignment & (alignment - 1))) {
      throw new TypeError('Invalid or duplicate decode arena region')
    }
    const offset = integer(Math.ceil(capacity / alignment) * alignment, 0, budget)
    capacity = integer(offset + bytes, 1, budget)
    offsets.set(name, { offset, bytes })
  }
  return {
    capacity,
    create() {
      const buffer = new ArrayBuffer(capacity)
      const views = new Map<string, Uint8Array>()
      for (const [name, { offset, bytes }] of offsets) {
        views.set(name, new Uint8Array(buffer, offset, bytes))
      }
      return {
        view(name: string) {
          const view = views.get(name)
          if (!view) throw new TypeError('Unknown decode arena region')
          return view
        },
      }
    },
  }
}

export async function warmMetallibCacheKey(input: {
  chip: string; macOS: string; metal: string; compilerFlags: readonly string[]; kernelSha256: string
}): Promise<string> {
  const { chip, macOS, metal, compilerFlags, kernelSha256 } = input
  if (![chip, macOS, metal, ...compilerFlags].every(value => typeof value === 'string' && value.trim())
      || !/^[0-9a-f]{64}$/.test(kernelSha256)) throw new TypeError('Invalid Metal cache identity')
  const serialized = JSON.stringify(['metallib-v1', chip, macOS, metal, compilerFlags, kernelSha256])
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(serialized))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}
