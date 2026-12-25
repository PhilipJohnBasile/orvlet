import Accelerate
import Foundation
import Metal

/// Cosine scoring engines of the helper: Accelerate (cblas_sgemv) and a Metal compute kernel.

let cosineMetalKernelSource = """
#include <metal_stdlib>
using namespace metal;
kernel void cosine_scores(device const float* matrix [[buffer(0)]],
                          device const float* query [[buffer(1)]],
                          device const float* norms [[buffer(2)]],
                          device float* out [[buffer(3)]],
                          constant uint& dim [[buffer(4)]],
                          constant uint& count [[buffer(5)]],
                          constant float& queryNorm [[buffer(6)]],
                          uint gid [[thread_position_in_grid]],
                          uint lane [[thread_index_in_simdgroup]]) {
    uint row = gid / 32;
    if (row >= count) return;
    device const float* r = matrix + (ulong)row * dim;
    float acc = 0.0;
    for (uint i = lane; i < dim; i += 32) acc += r[i] * query[i];
    float dot = simd_sum(acc);
    if (lane == 0) {
        float d = norms[row] * queryNorm;
        out[row] = (d > 0.0 && isfinite(dot)) ? dot / d : 0.0;
    }
}
"""

final class MetalContext {
    let device: MTLDevice
    let queue: MTLCommandQueue
    private var pipeline: MTLComputePipelineState?
    private var failed = false

    init?() {
        guard let device = MTLCreateSystemDefaultDevice(), let queue = device.makeCommandQueue() else { return nil }
        self.device = device
        self.queue = queue
    }

    func pipelineState() -> MTLComputePipelineState? {
        if let pipeline { return pipeline }
        if failed { return nil }
        do {
            let library = try device.makeLibrary(source: cosineMetalKernelSource, options: nil)
            guard let function = library.makeFunction(name: "cosine_scores") else { failed = true; return nil }
            pipeline = try device.makeComputePipelineState(function: function)
        } catch {
            failed = true
        }
        return pipeline
    }
}

let metalContext = MetalContext()

final class Corpus {
    let count: Int
    let dim: Int
    let bytes: Int
    let matrixBuffer: MTLBuffer?
    let raw: UnsafeMutableRawPointer
    private let ownsRaw: Bool
    var norms: [Float]
    var normsBuffer: MTLBuffer?

    init(count: Int, dim: Int) throws {
        self.count = count
        self.dim = dim
        self.bytes = count * dim * 4
        self.norms = [Float](repeating: 0, count: count)
        if let metal = metalContext, let buffer = metal.device.makeBuffer(length: bytes, options: .storageModeShared) {
            matrixBuffer = buffer
            raw = buffer.contents()
            ownsRaw = false
        } else {
            var pointer: UnsafeMutableRawPointer?
            guard posix_memalign(&pointer, 16384, max(bytes, 16)) == 0, let pointer else {
                throw CosineError(message: "Not enough memory for the corpus.")
            }
            matrixBuffer = nil
            raw = pointer
            ownsRaw = true
        }
    }

    deinit { if ownsRaw { free(raw) } }

    var matrix: UnsafeMutablePointer<Float> { raw.bindMemory(to: Float.self, capacity: count * dim) }

    /// Row norms; called once after the matrix bytes are in place.
    func finish() {
        let base = matrix
        for row in 0..<count {
            var sumSquares: Float = 0
            vDSP_svesq(base + row * dim, 1, &sumSquares, vDSP_Length(dim))
            norms[row] = sumSquares.isFinite ? sumSquares.squareRoot() : 0
        }
        if let metal = metalContext {
            normsBuffer = norms.withUnsafeBytes { metal.device.makeBuffer(bytes: $0.baseAddress!, length: max(count * 4, 4), options: .storageModeShared) }
        }
    }
}

func queryNorm(_ query: UnsafePointer<Float>, _ dim: Int) -> Float {
    var sumSquares: Float = 0
    vDSP_svesq(query, 1, &sumSquares, vDSP_Length(dim))
    return sumSquares.isFinite ? sumSquares.squareRoot() : 0
}

/// Cosine of every row against `query` into `out` (count floats). Returns the engine used.
func cosineScores(corpus: Corpus, query: UnsafePointer<Float>, out: UnsafeMutablePointer<Float>, choice: CosineEngineChoice, metalMinElements: Int) throws -> String {
    let qn = queryNorm(query, corpus.dim)
    var useMetal = choice == .metal || (choice == .auto && corpus.count * corpus.dim >= metalMinElements)
    if useMetal, let metal = metalContext, let state = metal.pipelineState(), let matrixBuffer = corpus.matrixBuffer, let normsBuffer = corpus.normsBuffer,
       let queryBuffer = metal.device.makeBuffer(bytes: query, length: corpus.dim * 4, options: .storageModeShared),
       let outBuffer = metal.device.makeBuffer(length: max(corpus.count * 4, 4), options: .storageModeShared),
       let commands = metal.queue.makeCommandBuffer(), let encoder = commands.makeComputeCommandEncoder() {
        var dim = UInt32(corpus.dim), count = UInt32(corpus.count), norm = qn
        encoder.setComputePipelineState(state)
        encoder.setBuffer(matrixBuffer, offset: 0, index: 0)
        encoder.setBuffer(queryBuffer, offset: 0, index: 1)
        encoder.setBuffer(normsBuffer, offset: 0, index: 2)
        encoder.setBuffer(outBuffer, offset: 0, index: 3)
        encoder.setBytes(&dim, length: 4, index: 4)
        encoder.setBytes(&count, length: 4, index: 5)
        encoder.setBytes(&norm, length: 4, index: 6)
        let group = min(256, state.maxTotalThreadsPerThreadgroup / 32 * 32)
        encoder.dispatchThreads(MTLSize(width: corpus.count * 32, height: 1, depth: 1), threadsPerThreadgroup: MTLSize(width: max(group, 32), height: 1, depth: 1))
        encoder.endEncoding()
        commands.commit()
        commands.waitUntilCompleted()
        if commands.status == .completed {
            memcpy(out, outBuffer.contents(), corpus.count * 4)
            return "metal"
        }
        if choice == .metal { throw CosineError(message: "The Metal command failed.") }
        useMetal = false
    }
    if choice == .metal && useMetal { throw CosineError(message: "Metal is not available.") }
    cblas_sgemv(CblasRowMajor, CblasNoTrans, Int32(corpus.count), Int32(corpus.dim), 1, corpus.matrix, Int32(corpus.dim), query, 1, 0, out, 1)
    for row in 0..<corpus.count {
        let denominator = corpus.norms[row] * qn
        let dot = out[row]
        out[row] = denominator > 0 && dot.isFinite ? dot / denominator : 0
    }
    return "accelerate"
}

/// Execute native work on a GCD worker at the requested QoS. The stdio owner waits for this frame
/// to finish, keeping corpus mutations and the reply stream ordered.
func cosineWork<T>(qos: CosineQoS, _ body: @escaping () -> T) -> T {
    let level: DispatchQoS
    switch qos {
    case .userInitiated: level = .userInitiated
    case .utility: level = .utility
    case .background: level = .background
    }
    var result: T?
    let complete = DispatchSemaphore(value: 0)
    let work = DispatchWorkItem(qos: level, flags: .enforceQoS) {
        result = body()
        complete.signal()
    }
    DispatchQueue.global(qos: level.qosClass).async(execute: work)
    complete.wait()
    return result!
}

/// Query-major cosine scores. Corpus rows are used as columns without a transpose copy.
func cosineBatchScores(corpus: Corpus, queries: [Float], queryCount: Int) -> [Float] {
    let rows = corpus.count, dim = corpus.dim
    var scores = [Float](repeating: 0, count: rows * queryCount)
    cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans,
        Int32(queryCount), Int32(rows), Int32(dim), 1,
        queries, Int32(dim), corpus.matrix, Int32(dim), 0, &scores, Int32(rows))
    queries.withUnsafeBufferPointer { queries in
        for index in 0..<queryCount {
            let norm = queryNorm(queries.baseAddress! + index * dim, dim)
            for row in 0..<rows {
                let output = index * rows + row
                let denominator = corpus.norms[row] * norm
                let dot = scores[output]
                scores[output] = denominator > 0 && dot.isFinite ? dot / denominator : 0
            }
        }
    }
    return scores
}
