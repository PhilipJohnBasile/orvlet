// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of row 3399's full MSL audit in
// `packages/shared/src/wave-a4/tensorfold-msl-guard-and-mlx-swift-sync.ts`:
// `auditMetalTranslationUnit` and `auditMetalLibraryLoadSafety`, built on the
// preprocessor/lexer port in MslPreprocessorLexerRow3399.swift. Static
// analysis only: no Metal compilation, no GPU execution.

import Foundation

struct MslSizeAttribute3399: Equatable, Sendable {
  var name: String
  var resolvedThreads: [Int]?
  var line: Int
  var branch: [MslBranchCoord3399]
}

struct MslThreadgroupSlot3399: Equatable, Sendable {
  var index: Int
  var line: Int
  var branch: [MslBranchCoord3399]
}

struct MslThreadgroupAllocation3399: Equatable, Sendable {
  var name: String
  var typeName: String
  var bytes: Int?
  var alignment: Int
  var dynamic: Bool
  var expression: String
  var line: Int
  var branch: [MslBranchCoord3399]
}

struct MslAuditedKernel3399: Equatable, Sendable {
  var name: String
  var templateName: String?
  var isTemplate: Bool
  var instantiated: Bool
  var line: Int
  var safe: Bool
  var staticThreadgroupBytes: Int
  var sizeAttributes: [MslSizeAttribute3399]
  var threadgroupSlots: [MslThreadgroupSlot3399]
  var allocations: [MslThreadgroupAllocation3399]
}

struct MslAuditOptions3399 {
  var filePath: String? = nil
  var resolveInclude: ((String, String?) -> (path: String, content: String)?)? = nil
  var allowUnusedMacros: Bool? = nil
}

struct MslTranslationUnitAudit3399: Equatable, Sendable {
  var safe: Bool
  var kernels: [String]
  var parsedKernels: [MslAuditedKernel3399]
  var errors: [String]
  var diagnostics: [MslDiagnostic3399]
}

private let sizeAttrs3399: Set<String> = [
  "max_total_threads_per_threadgroup", "required_threads_per_threadgroup", "reqd_work_group_size", "threadgroup_size",
]

private func positive3399Audit(_ value: Int?) -> Bool { (value ?? 0) > 0 }

func auditMetalTranslationUnit3399(_ source: String, _ reservations: [Int: Int] = [:],
                                   _ options: MslAuditOptions3399 = MslAuditOptions3399()) -> MslTranslationUnitAudit3399 {
  let preprocessOptions = MslPreprocessOptions3399(filePath: options.filePath, resolveInclude: options.resolveInclude)
  let scanned = scanMslDeclarations3399(source, preprocessOptions)
  var diagnostics = scanned.diagnostics
  var parsedKernels: [MslAuditedKernel3399] = []
  var validatedKernels: [String] = []
  var seenOwners: [(name: String, branch: [MslBranchCoord3399])] = []

  func auditOne(_ def: MslRawKernelDef3399, _ name: String, _ args: [[MslToken3399]]?,
                _ instantiated: Bool, _ callLine: Int, _ callBranch: [MslBranchCoord3399]) {
    var kernelSafe = !diagnostics.contains { $0.kernel == name }
    func fail(_ line: Int, _ reason: String) {
      diagnostics.append(MslDiagnostic3399(line: line, precision: "line", reason: reason, kernel: name))
      kernelSafe = false
    }
    let effBranch = def.branch + callBranch.filter { c in !def.branch.contains { $0.forkId == c.forkId } }
    func mergeBr(_ b: [MslBranchCoord3399]) -> [MslBranchCoord3399] {
      b + effBranch.filter { c in !b.contains { $0.forkId == c.forkId } }
    }
    if seenOwners.contains(where: { $0.name == name && branchesOverlap3399($0.branch, effBranch) }) {
      fail(callLine, "Invalid or duplicate kernel owner")
    } else {
      seenOwners.append((name: name, branch: effBranch))
    }

    var intEnv = scanned.globalInts
    var typeEnv = scanned.globalAliases
    var tplTypes = Set<String>()
    var localTypes = Set(scanned.knownTypes)
    if let templateParams = def.templateParams {
      for (idx, param) in templateParams.enumerated() {
        let a = args.flatMap { $0.indices.contains(idx) && !$0[idx].isEmpty ? $0[idx] : nil } ?? param.defaultTokens
        if param.isType {
          tplTypes.insert(param.name)
          if !a.isEmpty { typeEnv[param.name] = a.map(\.text).joined(separator: " ") }
        } else if !a.isEmpty, let value = evalMslConstInt3399(a, intEnv, typeEnv) {
          intEnv[param.name] = value
        }
      }
    }

    var sizeAttributes: [MslSizeAttribute3399] = []
    var threadgroupSlots: [MslThreadgroupSlot3399] = []
    var allocations: [MslThreadgroupAllocation3399] = []
    struct ByteItem3399 { var bytes: Int; var alignment: Int; var branch: [MslBranchCoord3399]; var line: Int }
    var byteItems: [ByteItem3399] = []

    for ha in def.headerAttrs {
      let br = mergeBr(ha.branch)
      for item in splitMslTopLevel3399(ha.tokens) {
        let an = item.first?.text ?? ""
        if an.isEmpty { fail(ha.line, "Malformed attribute"); continue }
        if sizeAttrs3399.contains(an) {
          guard item.count > 1, item[1].text == "(", item.last?.text == ")" else {
            fail(ha.line, "Invalid or duplicate threadgroup size"); continue
          }
          let dims = splitMslTopLevel3399(Array(item[2..<item.count - 1]))
          guard (1...3).contains(dims.count), !dims.contains(where: \.isEmpty) else {
            fail(ha.line, "Invalid or duplicate threadgroup size"); continue
          }
          let vals = dims.map { evalMslConstInt3399($0, intEnv, typeEnv) }
          if vals.contains(where: { ($0 ?? 1) <= 0 }) || sizeAttributes.contains(where: { branchesOverlap3399($0.branch, br) }) {
            fail(ha.line, "Invalid or duplicate threadgroup size")
          } else {
            sizeAttributes.append(MslSizeAttribute3399(
              name: an, resolvedThreads: vals.allSatisfy({ $0 != nil }) ? vals.map { $0! } : nil,
              line: ha.line, branch: br))
          }
        } else if an != "kernel", an != "host_name" {
          fail(ha.line, "Unsupported kernel attribute")
        }
      }
    }

    for pSeg in splitMslTopLevel3399(def.paramTokens) {
      if pSeg.isEmpty { continue }
      var hasSlot = false
      var bare: [MslToken3399] = []
      var k = 0
      while k < pSeg.count {
        if pSeg[k].text == "[[" {
          let ln = pSeg[k].line
          let br = mergeBr(pSeg[k].branch)
          var inner: [MslToken3399] = []
          k += 1
          while k < pSeg.count, pSeg[k].text != "]]" { inner.append(pSeg[k]); k += 1 }
          guard k < pSeg.count, pSeg[k].text == "]]" else { fail(ln, "Malformed attribute"); break }
          for it in splitMslTopLevel3399(inner) {
            let an = it.first?.text ?? ""
            if an.isEmpty || sizeAttrs3399.contains(an) {
              fail(ln, "Unsupported kernel attribute")
            } else if an == "threadgroup" {
              hasSlot = true
              let idx = it.count > 1 && it[1].text == "(" && it.last?.text == ")"
                ? evalMslConstInt3399(Array(it[2..<it.count - 1]), intEnv, typeEnv) : nil
              if idx == nil || idx! < 0 || threadgroupSlots.contains(where: { $0.index == idx! && branchesOverlap3399($0.branch, br) }) {
                fail(ln, "Invalid or duplicate threadgroup reservation")
              } else {
                threadgroupSlots.append(MslThreadgroupSlot3399(index: idx!, line: ln, branch: br))
                let resSize = reservations[idx!]
                if !positive3399Audit(resSize) {
                  fail(ln, "Missing threadgroup reservation size")
                } else {
                  byteItems.append(ByteItem3399(bytes: resSize!, alignment: 16, branch: br, line: ln))
                }
              }
            }
          }
        } else {
          bare.append(pSeg[k])
        }
        k += 1
      }
      if bare.contains(where: { $0.text == "threadgroup" }) != hasSlot {
        fail(bare.first?.line ?? callLine, "Unbound threadgroup argument")
      }
    }

    let bt = def.bodyTokens
    var pd = 0
    var atStmt = true
    var k = 0
    while k < bt.count {
      let tk = bt[k]
      if tk.text == "(" { pd += 1; atStmt = false; k += 1; continue }
      if tk.text == ")" { pd = max(0, pd - 1); if pd == 0 { atStmt = true }; k += 1; continue }
      if tk.text == "{" || tk.text == "}" || tk.text == ";" { atStmt = true; k += 1; continue }
      if tk.text == "[[" || sizeAttrs3399.contains(tk.text) || tk.text == "threadgroup_imageblock" {
        fail(tk.line, tk.text == "threadgroup_imageblock" ? "Unsupported kernel syntax" : "Unsupported body attribute")
        k += 1; continue
      }
      if pd == 0 && (tk.text == "typedef" || tk.text == "using") {
        var st: [MslToken3399] = []
        var ad = 0
        var badAlias = false
        while k < bt.count, bt[k].text != ";" {
          let cur = bt[k]; k += 1; st.append(cur)
          if cur.text == "<" { ad += 1 } else if cur.text == ">" { ad = max(0, ad - 1) }
          else if cur.text == ">>" { ad = max(0, ad - 2) }
          if ad == 0 && (cur.text == "threadgroup" || cur.text == "threadgroup_imageblock") { badAlias = true }
        }
        if badAlias {
          fail(tk.line, "Unsupported kernel syntax")
        } else if st.first?.text == "typedef", st.count >= 3, st.last?.kind == .id {
          let alias = st[st.count - 1].text
          localTypes.insert(alias)
          typeEnv[alias] = st.dropFirst().dropLast().map(\.text).joined(separator: " ")
        } else if st.first?.text == "using", st.count > 2, st[1].kind == .id, st[2].text == "=" {
          localTypes.insert(st[1].text)
          typeEnv[st[1].text] = st.dropFirst(3).map(\.text).joined(separator: " ")
        }
        atStmt = true
        continue
      }
      if pd == 0 && atStmt && (tk.text == "constexpr" || tk.text == "const") {
        var m = k
        var st: [MslToken3399] = []
        while m < bt.count, bt[m].text != ";", bt[m].text != "{" { st.append(bt[m]); m += 1 }
        if let eq = st.firstIndex(where: { $0.text == "=" }), eq > 0, st[eq - 1].kind == .id,
           !st.contains(where: { $0.text == "threadgroup" }),
           let value = evalMslConstInt3399(Array(st[st.index(after: eq)...]), intEnv, typeEnv) {
          intEnv[st[eq - 1].text] = value
        }
        k += 1
        continue
      }
      if pd == 0, atStmt, tk.text == "threadgroup" {
        let declLine = tk.line
        let declBr = mergeBr(tk.branch)
        var st: [MslToken3399] = []
        k += 1
        var sbd = 0
        while k < bt.count, !(bt[k].text == ";" && sbd == 0) {
          if bt[k].text == "{" { sbd += 1 } else if bt[k].text == "}" { sbd = max(0, sbd - 1) }
          st.append(bt[k]); k += 1
        }
        guard k < bt.count, bt[k].text == ";" else { fail(declLine, "Unsupported threadgroup allocation"); break }
        atStmt = true
        var ti = 0
        var hasAngle = false
        var typeParts: [String] = []
        while ti < st.count,
              ["const", "volatile", "unsigned", "signed", "struct", "typename", "::"].contains(st[ti].text)
              || (typeParts.isEmpty && st[ti].kind == .id)
              || (typeParts.last == "::" && st[ti].kind == .id)
              || (["const", "volatile", "unsigned", "signed", "struct", "typename"].contains(typeParts.last ?? "") && st[ti].kind == .id) {
          typeParts.append(st[ti].text); ti += 1
          if ti < st.count, st[ti].text == "<" {
            hasAngle = true
            var ad = 0
            while ti < st.count {
              let s = st[ti].text; ti += 1; typeParts.append(s)
              if s == "<" { ad += 1 } else if s == ">" { ad -= 1; if ad <= 0 { break } }
            }
          }
        }
        let rawType = typeParts.filter { !["const", "volatile", "struct", "typename"].contains($0) }
          .joined(separator: " ").replacingOccurrences(of: " :: ", with: "::")
        let baseId = rawType.split(separator: "<", maxSplits: 1).first.map(String.init) ?? rawType
        for dSeg in splitMslTopLevel3399(Array(st.dropFirst(ti))) {
          let eqIdx = dSeg.firstIndex { $0.text == "=" }
          let lhs = eqIdx.map { Array(dSeg[..<$0]) } ?? dSeg
          var di = 0
          var ptrs = 0
          while di < lhs.count, ["*", "&", "const", "volatile"].contains(lhs[di].text) {
            if lhs[di].text == "*" || lhs[di].text == "&" { ptrs += 1 }
            di += 1
          }
          guard di < lhs.count, lhs[di].kind == .id else {
            fail(declLine, "Unknown threadgroup declaration"); continue
          }
          let varTok = lhs[di]; di += 1
          var dims: [[MslToken3399]] = []
          var badDim = false
          while di < lhs.count {
            guard lhs[di].text == "[" else { badDim = true; break }
            di += 1
            var dim: [MslToken3399] = []
            var b = 1
            while di < lhs.count, b > 0 {
              let x = lhs[di]; di += 1
              if x.text == "[" { b += 1 }
              else if x.text == "]]", b >= 2 { b -= 2; if b == 0 { dim.append(MslToken3399(text: "]", line: x.line, kind: .punct, branch: x.branch)); break } }
              else if x.text == "]" { b -= 1; if b == 0 { break } }
              dim.append(x)
            }
            if b != 0 { badDim = true; break }
            dims.append(dim)
          }
          if badDim { fail(declLine, "Unsupported threadgroup allocation"); continue }
          if ptrs > 0, dims.isEmpty { continue }
          let mapped = resolveTypeAlias3399(rawType, typeEnv)
          let elemBytes = ptrs > 0 ? 8 : mslTypeStorageBytes3399(mapped)
          let exprStr = dims.map { "[\($0.map(\.text).joined())]" }.joined() == "" ? "[1]" : dims.map { "[\($0.map(\.text).joined())]" }.joined()
          if elemBytes == nil {
            if tplTypes.contains(baseId) || localTypes.contains(baseId) || hasAngle || baseId.contains("::") {
              allocations.append(MslThreadgroupAllocation3399(
                name: varTok.text, typeName: mapped, bytes: nil, alignment: 16, dynamic: true,
                expression: exprStr, line: declLine, branch: declBr))
              fail(declLine, "Dynamic or template-dependent threadgroup allocation: \(mapped) \(varTok.text)\(exprStr)")
            } else {
              fail(declLine, "Unknown threadgroup element layout")
            }
            continue
          }
          var count = 1
          var dyn = false
          var invalid = false
          for d in dims {
            if d.isEmpty { invalid = true; break }
            if let v = evalMslConstInt3399(d, intEnv, typeEnv) {
              if v <= 0 { invalid = true; break }
              count *= v
            } else { dyn = true }
          }
          if invalid { fail(declLine, "Unknown threadgroup extent"); continue }
          let bytes = dyn ? nil : elemBytes! * count
          allocations.append(MslThreadgroupAllocation3399(
            name: varTok.text, typeName: ptrs > 0 ? "\(mapped)*" : mapped, bytes: bytes,
            alignment: elemBytes!, dynamic: dyn, expression: exprStr, line: declLine, branch: declBr))
          if dyn || bytes == nil {
            fail(declLine, "Dynamic or template-dependent threadgroup allocation: \(mapped) \(varTok.text)\(exprStr)")
          } else {
            byteItems.append(ByteItem3399(bytes: bytes!, alignment: elemBytes!, branch: declBr, line: declLine))
          }
        }
        k += 1
        continue
      }
      if tk.text != "const", tk.text != "volatile", tk.text != "static", tk.text != "else" { atStmt = false }
      k += 1
    }

    let staticThreadgroupBytes = computeMaxBranchBytes3399(
      byteItems.map { BranchByteItem3399(bytes: $0.bytes, alignment: $0.alignment, branch: $0.branch) })
    if staticThreadgroupBytes > 32768 {
      fail(byteItems.last?.line ?? callLine, "Threadgroup storage exceeds 32 KiB")
    }
    if kernelSafe { validatedKernels.append(name) }
    parsedKernels.append(MslAuditedKernel3399(
      name: name, templateName: def.templateParams != nil ? def.name : nil,
      isTemplate: def.templateParams != nil, instantiated: instantiated, line: callLine,
      safe: kernelSafe, staticThreadgroupBytes: staticThreadgroupBytes,
      sizeAttributes: sizeAttributes, threadgroupSlots: threadgroupSlots, allocations: allocations))
  }

  let instTargets = Set(scanned.instantiations.map(\.target))
  for def in scanned.primaryDefs where def.templateParams == nil || !instTargets.contains(def.name) {
    auditOne(def, def.name, nil, false, def.line, def.branch)
  }
  for inst in scanned.instantiations {
    let cands = (scanned.templateMap[inst.target] ?? []).filter { branchesOverlap3399($0.branch, inst.branch) }
    let chosen = cands.first { ($0.templateParams?.count ?? 0) >= inst.args.count } ?? cands.first
    if let chosen {
      auditOne(chosen, inst.hostName, inst.args, true, inst.line, inst.branch)
    } else {
      diagnostics.append(MslDiagnostic3399(line: inst.line, precision: "line",
                                           reason: "Unresolved kernel template: \(inst.target)", kernel: inst.hostName))
    }
  }

  if parsedKernels.isEmpty, diagnostics.isEmpty {
    if let firstSpliceLine = scanned.firstSpliceLine {
      diagnostics.append(MslDiagnostic3399(line: firstSpliceLine, precision: "line", reason: "Unsupported line splice"))
    } else {
      diagnostics.append(MslDiagnostic3399(line: 1, precision: "file", reason: "No kernel entrypoint"))
    }
  } else if options.allowUnusedMacros != true, !scanned.hasNonDefineDirectives, !scanned.unreferencedMacros.isEmpty {
    for macro in scanned.unreferencedMacros {
      diagnostics.append(MslDiagnostic3399(line: macro.line, precision: "line", reason: "Unreferenced preprocessor macro: \(macro.name)"))
    }
  }
  let safe = diagnostics.isEmpty && !validatedKernels.isEmpty
  return MslTranslationUnitAudit3399(safe: safe, kernels: validatedKernels, parsedKernels: parsedKernels,
                                     errors: diagnostics.map(\.reason), diagnostics: diagnostics)
}

func auditMetalLibraryLoadSafety3399(_ source: String, _ reservations: [Int: Int] = [:],
                                     _ options: MslAuditOptions3399 = MslAuditOptions3399()) -> (safe: Bool, kernels: [String], errors: [String]) {
  let result = auditMetalTranslationUnit3399(source, reservations, options)
  return (safe: result.safe, kernels: result.kernels, errors: result.errors)
}
