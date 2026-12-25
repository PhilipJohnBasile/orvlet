// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import MLX

/// Loads a named subset of one safetensors file through the production MLX reader
/// (specs/orvlet-engine-safetensors-loading-v153-row-1194.md, "Slicing").
/// A Metal-targeted load uses the row 1116 copy-on-write mapping, so tensors that are not
/// selected are never read; a CPU-targeted load uses the buffered reader and reads only the
/// selected ranges when they are evaluated.
enum NativeSafetensorsSlice {
  enum Storage: String, Sendable { case memoryMapped = "memory_mapped", buffered, mixed }

  /// Per-load split of tensor bytes by actual backing (row 1116 load report): bytes in the
  /// copy-on-write weight mapping versus bytes copied into an aligned allocation (per-tensor
  /// copy path or the buffered reader).
  struct LoadReport: Sendable, Equatable {
    let mappedBytes: Int
    let mappedTensors: Int
    let copiedBytes: Int
    let copiedTensors: Int
    var storage: Storage {
      if copiedBytes == 0 && copiedTensors == 0 { return .memoryMapped }
      if mappedBytes == 0 && mappedTensors == 0 { return .buffered }
      return .mixed
    }
  }

  struct TensorRange: Sendable, Equatable {
    let name: String
    let start: Int
    let end: Int
  }

  struct Header: Sendable {
    let dataStart: Int
    let fileSize: Int
    let tensors: [TensorRange]
  }

  struct Selection {
    let arrays: [String: MLXArray]
    let storage: Storage
    let header: Header
    /// Mapped-versus-copied bytes over the whole file's tensors (row 1116).
    let loadReport: LoadReport
  }

  struct Residency: Sendable, Equatable {
    let pageSize: Int
    let selectedPages: Int
    let selectedResidentPages: Int
    /// Pages that hold only unselected tensor bytes (no header or selected bytes).
    let unselectedPages: Int
    let unselectedResidentPages: Int
  }

  static let mappedRegionMarker = ".orvlet-mlx-weight-map-"

  static func header(_ url: URL) throws -> Header {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    let fileSize = Int(try handle.seekToEnd())
    try handle.seek(toOffset: 0)
    guard let prefix = try handle.read(upToCount: 8), prefix.count == 8 else { throw invalid("The safetensors header is truncated.") }
    let length = prefix.withUnsafeBytes { $0.loadUnaligned(as: UInt64.self) }.littleEndian
    guard length > 0, length < 100_000_000, Int(length) <= fileSize - 8,
      let data = try handle.read(upToCount: Int(length)), data.count == Int(length),
      let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw invalid("The safetensors header is invalid.")
    }
    let dataStart = 8 + Int(length)
    var tensors: [TensorRange] = []
    for (name, value) in json where name != "__metadata__" {
      guard let entry = value as? [String: Any], let offsets = entry["data_offsets"] as? [Int], offsets.count == 2,
        offsets[0] >= 0, offsets[0] <= offsets[1], dataStart + offsets[1] <= fileSize else {
        throw invalid("The safetensors tensor range for \(name) is invalid.")
      }
      tensors.append(.init(name: name, start: dataStart + offsets[0], end: dataStart + offsets[1]))
    }
    return .init(dataStart: dataStart, fileSize: fileSize, tensors: tensors.sorted { $0.start < $1.start })
  }

  /// Returns only the tensors whose name is listed or starts with one of the prefixes.
  /// Unselected arrays are released before return and are never evaluated.
  static func load(url: URL, names: Set<String>, prefixes: [String], device: Device) throws -> Selection {
    let header = try header(url)
    let wanted = Set(header.tensors.map(\.name).filter { name in
      names.contains(name) || prefixes.contains { name.hasPrefix($0) }
    })
    let missing = names.subtracting(header.tensors.map(\.name))
    guard missing.isEmpty else { throw invalid("The safetensors file has no tensor named \(missing.sorted().joined(separator: ", ")).") }
    guard !wanted.isEmpty else { throw invalid("Select at least one tensor by name or prefix.") }
    let all = try Device.withDefaultDevice(device) {
      try MLX.loadArrays(url: url, stream: .device(device))
    }
    let arrays = all.filter { wanted.contains($0.key) }
    eval(Array(arrays.values))
    let report = loadReport(all: all, selected: arrays, header: header)
    return .init(arrays: arrays, storage: report.storage, header: header, loadReport: report)
  }

  /// Classifies tensors by backing region and sums the header's byte ranges. When the mapped
  /// loader ran (a selected tensor is mapped), every array was materialized at load time —
  /// mapped or copied by the per-tensor copy path — so reading each pointer faults nothing in.
  /// Otherwise the buffered reader owns the file: unselected arrays stay untouched (reading
  /// them would evaluate them) and every tensor counts as copied, which is what the buffered
  /// reader does when a tensor is read.
  static func loadReport(all: [String: MLXArray], selected: [String: MLXArray], header: Header) -> LoadReport {
    let mappedLoaderRan = selected.values.contains(where: isMemoryMapped)
    var mappedBytes = 0
    var mappedTensors = 0
    var copiedBytes = 0
    var copiedTensors = 0
    for tensor in header.tensors {
      let bytes = tensor.end - tensor.start
      if mappedLoaderRan, let array = all[tensor.name], isMemoryMapped(array) {
        mappedBytes += bytes
        mappedTensors += 1
      } else {
        copiedBytes += bytes
        copiedTensors += 1
      }
    }
    return .init(mappedBytes: mappedBytes, mappedTensors: mappedTensors,
      copiedBytes: copiedBytes, copiedTensors: copiedTensors)
  }

  /// True when the array's bytes live in a row 1116 copy-on-write weight mapping.
  static func isMemoryMapped(_ array: MLXArray) -> Bool {
    guard let pointer = array.asData(access: .noCopy).data.withUnsafeBytes({ $0.baseAddress }) else { return false }
    return regionFilename(pointer)?.contains(mappedRegionMarker) == true
  }

  /// The file backing the VM region that contains `pointer`, or nil. The kernel's region lookup
  /// returns the first region at or after an address, so a pointer outside any file mapping (an
  /// MLX allocation) could otherwise be attributed to the next mapping above it; the region is
  /// therefore checked to contain the pointer.
  static func regionFilename(_ pointer: UnsafeRawPointer) -> String? {
    let address = UInt64(UInt(bitPattern: pointer))
    var info = proc_regionwithpathinfo()
    let size = Int32(MemoryLayout<proc_regionwithpathinfo>.size)
    guard proc_pidinfo(getpid(), PROC_PIDREGIONPATHINFO, address, &info, size) == size else { return nil }
    let start = info.prp_prinfo.pri_address, length = info.prp_prinfo.pri_size
    guard address >= start, address - start < length else { return nil }
    let path = withUnsafeBytes(of: info.prp_vip.vip_path) { raw in
      String(decoding: raw.prefix { $0 != 0 }, as: UTF8.self)
    }
    return path.isEmpty ? nil : path
  }

  /// Page residency of the mapping that backs a memory-mapped selection, measured with
  /// `mincore`. Returns nil for a buffered selection. Residency is the page-cache state of
  /// the mapped snapshot, so an unselected page that another reader cached also counts.
  static func residency(_ selection: Selection) -> Residency? {
    guard selection.storage == .memoryMapped,
      let (name, array) = selection.arrays.min(by: { $0.key < $1.key }),
      let range = selection.header.tensors.first(where: { $0.name == name }),
      let pointer = array.asData(access: .noCopy).data.withUnsafeBytes({ $0.baseAddress }) else { return nil }
    let pageSize = Int(getpagesize())
    let baseAddress = UInt(bitPattern: pointer) &- UInt(range.start)
    guard baseAddress % UInt(pageSize) == 0, let base = UnsafeMutableRawPointer(bitPattern: baseAddress) else { return nil }
    let pageCount = (selection.header.fileSize + pageSize - 1) / pageSize
    var vector = [CChar](repeating: 0, count: pageCount)
    guard mincore(base, pageCount * pageSize, &vector) == 0 else { return nil }
    // 0 = only unselected tensor bytes, 1 = selected bytes, 2 = header bytes.
    var owner = [UInt8](repeating: 0, count: pageCount)
    for page in 0...((selection.header.dataStart - 1) / pageSize) { owner[page] = 2 }
    for tensor in selection.header.tensors where selection.arrays[tensor.name] != nil && tensor.end > tensor.start {
      for page in (tensor.start / pageSize)...((tensor.end - 1) / pageSize) where owner[page] == 0 { owner[page] = 1 }
    }
    var counts = (selected: 0, selectedResident: 0, unselected: 0, unselectedResident: 0)
    for page in 0..<pageCount {
      let resident = Int32(vector[page]) & MINCORE_INCORE != 0
      switch owner[page] {
      case 1: counts.selected += 1; if resident { counts.selectedResident += 1 }
      case 0: counts.unselected += 1; if resident { counts.unselectedResident += 1 }
      default: break
      }
    }
    return .init(pageSize: pageSize, selectedPages: counts.selected, selectedResidentPages: counts.selectedResident,
      unselectedPages: counts.unselected, unselectedResidentPages: counts.unselectedResident)
  }

  static func invalid(_ message: String) -> CoreFailure { .init(code: "invalid_input", message: message) }
}

/// `orvlet-engine safetensors-slice` prints one JSON receipt for a named-tensor load.
enum EngineSafetensorsSliceCommand {
  static let usage = "Usage: orvlet-engine safetensors-slice --file <model.safetensors> (--tensor <name> | --prefix <name prefix>)... [--device gpu|cpu]"

  static func run(_ arguments: [String], write: (String) -> Void) -> Int32 {
    var file: String?
    var names = Set<String>()
    var prefixes: [String] = []
    var device = Device.gpu
    var index = 0
    while index < arguments.count {
      let flag = arguments[index]
      guard index + 1 < arguments.count else { write(usage); return 2 }
      let value = arguments[index + 1]
      switch flag {
      case "--file": file = value
      case "--tensor": names.insert(value)
      case "--prefix": prefixes.append(value)
      case "--device":
        switch value {
        case "gpu": device = .gpu
        case "cpu": device = .cpu
        default: write(usage); return 2
        }
      default: write(usage); return 2
      }
      index += 2
    }
    guard let file, !names.isEmpty || !prefixes.isEmpty else { write(usage); return 2 }
    do {
      let selection = try NativeSafetensorsSlice.load(url: URL(fileURLWithPath: file), names: names,
        prefixes: prefixes, device: device)
      // Measure residency before the checksums read every selected byte.
      let loaded = NativeSafetensorsSlice.residency(selection)
      var tensors: [[String: Any]] = []
      for name in selection.arrays.keys.sorted() {
        let array = selection.arrays[name]!
        let checksum = Device.withDefaultDevice(device) { array.asType(.float32).sum().item(Float.self) }
        tensors.append(["name": name, "dtype": "\(array.dtype)", "shape": array.shape, "sum": Double(checksum)])
      }
      let read = NativeSafetensorsSlice.residency(selection)
      func residency(_ value: NativeSafetensorsSlice.Residency?) -> Any {
        guard let value else { return NSNull() }
        return ["page_size": value.pageSize, "selected_pages": value.selectedPages,
          "selected_resident_pages": value.selectedResidentPages, "unselected_pages": value.unselectedPages,
          "unselected_resident_pages": value.unselectedResidentPages]
      }
      let receipt: [String: Any] = [
        "object": "orvlet.safetensors-slice", "file": file, "device": device == .gpu ? "gpu" : "cpu",
        "storage": selection.storage.rawValue, "file_tensors": selection.header.tensors.count,
        "mapped_bytes": selection.loadReport.mappedBytes, "mapped_tensors": selection.loadReport.mappedTensors,
        "copied_bytes": selection.loadReport.copiedBytes, "copied_tensors": selection.loadReport.copiedTensors,
        "selected_tensors": tensors, "residency_after_load": residency(loaded), "residency_after_read": residency(read),
      ]
      let data = try JSONSerialization.data(withJSONObject: receipt, options: [.sortedKeys])
      write(String(decoding: data, as: UTF8.self))
      return 0
    } catch {
      write(LocalModelServer.message(for: error))
      return 1
    }
  }
}
