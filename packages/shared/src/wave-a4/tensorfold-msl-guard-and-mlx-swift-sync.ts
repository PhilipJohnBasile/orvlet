// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import {
  branchesOverlap, evalMslConstInt, mslTypeStorageBytes, preprocessAndLexMsl, resolveTypeAlias, scanMslDeclarations, splitMslTopLevel,
  type MslBranchCoord, type MslDiagnostic, type MslIncludeResolver, type MslPreprocessOptions, type MslRawKernelDef, type MslToken,
} from "./msl-preprocessor-and-lexer.js";

export {
  branchesOverlap, evalMslConstInt, mslTypeStorageBytes, preprocessAndLexMsl, resolveTypeAlias, scanMslDeclarations, splitMslTopLevel,
  type MslBranchCoord, type MslDiagnostic, type MslIncludeResolver, type MslPreprocessOptions, type MslRawKernelDef, type MslToken,
};

export interface MslSizeAttribute { readonly name: string; readonly resolvedThreads: readonly number[] | null; readonly line: number; readonly branch: readonly MslBranchCoord[] }
export interface MslThreadgroupSlot { readonly index: number; readonly line: number; readonly branch: readonly MslBranchCoord[] }
export interface MslThreadgroupAllocation {
  readonly name: string; readonly typeName: string; readonly bytes: number | null; readonly alignment: number;
  readonly dynamic: boolean; readonly expression: string; readonly line: number; readonly branch: readonly MslBranchCoord[];
}
export interface MslAuditedKernel {
  readonly name: string; readonly templateName?: string; readonly isTemplate: boolean; readonly instantiated: boolean;
  readonly line: number; readonly safe: boolean; readonly staticThreadgroupBytes: number;
  readonly sizeAttributes: readonly MslSizeAttribute[]; readonly threadgroupSlots: readonly MslThreadgroupSlot[];
  readonly allocations: readonly MslThreadgroupAllocation[];
}
export interface MslAuditOptions extends MslPreprocessOptions { readonly allowUnusedMacros?: boolean }
export interface MslTranslationUnitAudit {
  readonly safe: boolean; readonly kernels: string[]; readonly parsedKernels: readonly MslAuditedKernel[];
  readonly errors: string[]; readonly diagnostics: readonly MslDiagnostic[];
}

const SIZE_ATTRS = new Set(["max_total_threads_per_threadgroup", "required_threads_per_threadgroup", "reqd_work_group_size", "threadgroup_size"]);

function positive(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0;
}

function computeMaxBranchBytes(items: readonly { bytes: number; alignment: number; branch: readonly MslBranchCoord[] }[]): number {
  if (items.length === 0) return 0;
  const forkIds = [...new Set(items.flatMap((it) => it.branch.map((b) => b.forkId)))];
  const sumAligned = (seq: readonly { bytes: number; alignment: number }[]) => {
    let total = 0;
    for (const it of seq) total = Math.ceil(total / it.alignment) * it.alignment + it.bytes;
    return total;
  };
  if (forkIds.length === 0 || forkIds.length > 8) return sumAligned(items);
  const armsPerFork = forkIds.map((fid) => [...new Set(items.flatMap((it) => it.branch.filter((b) => b.forkId === fid).map((b) => b.arm))), -1]);
  const chosen = new Map<number, number>();
  let maxBytes = 0;
  const walk = (idx: number) => {
    if (idx === forkIds.length) {
      maxBytes = Math.max(maxBytes, sumAligned(items.filter((it) => it.branch.every((b) => chosen.get(b.forkId) === b.arm))));
      return;
    }
    const fid = forkIds[idx]!;
    for (const arm of armsPerFork[idx]!) { chosen.set(fid, arm); walk(idx + 1); }
  };
  walk(0);
  return maxBytes;
}

export function auditMetalTranslationUnit(
  source: string,
  reservations: Readonly<Record<number, number>> = {},
  options?: MslAuditOptions,
): MslTranslationUnitAudit {
  const scanned = scanMslDeclarations(source, options);
  const diagnostics: MslDiagnostic[] = [...scanned.diagnostics];
  const parsedKernels: MslAuditedKernel[] = [], validatedKernels: string[] = [];
  const seenOwners: { name: string; branch: readonly MslBranchCoord[] }[] = [];

  const auditOne = (def: MslRawKernelDef, name: string, args: readonly (readonly MslToken[])[] | null, instantiated: boolean, callLine: number, callBranch: readonly MslBranchCoord[]) => {
    let kernelSafe = !diagnostics.some((d) => d.kernel === name);
    const fail = (line: number, reason: string) => { diagnostics.push({ line, precision: "line", reason, kernel: name }); kernelSafe = false; };
    const effBranch = [...def.branch, ...callBranch.filter((c) => !def.branch.some((d) => d.forkId === c.forkId))];
    const mergeBr = (b: readonly MslBranchCoord[]) => [...b, ...effBranch.filter((c) => !b.some((d) => d.forkId === c.forkId))];
    if (seenOwners.some((o) => o.name === name && branchesOverlap(o.branch, effBranch))) fail(callLine, "Invalid or duplicate kernel owner");
    else seenOwners.push({ name, branch: effBranch });

    const intEnv = new Map(scanned.globalInts), typeEnv = new Map(scanned.globalAliases), tplTypes = new Set<string>(), localTypes = new Set(scanned.knownTypes);
    def.templateParams?.forEach((p, idx) => {
      const a = args?.[idx]?.length ? args[idx]! : p.defaultTokens;
      if (p.isType) { tplTypes.add(p.name); if (a.length) typeEnv.set(p.name, a.map((x) => x.text).join(" ")); }
      else if (a.length) { const v = evalMslConstInt(a, intEnv, typeEnv); if (v !== null) intEnv.set(p.name, v); }
    });

    const sizeAttributes: MslSizeAttribute[] = [], threadgroupSlots: MslThreadgroupSlot[] = [], allocations: MslThreadgroupAllocation[] = [];
    const byteItems: { bytes: number; alignment: number; branch: readonly MslBranchCoord[]; line: number }[] = [];

    for (const ha of def.headerAttrs) {
      const br = mergeBr(ha.branch);
      for (const item of splitMslTopLevel(ha.tokens)) {
        const an = item[0]?.text ?? "";
        if (!an) { fail(ha.line, "Malformed attribute"); continue; }
        if (SIZE_ATTRS.has(an)) {
          if (item[1]?.text !== "(" || item[item.length - 1]?.text !== ")") { fail(ha.line, "Invalid or duplicate threadgroup size"); continue; }
          const dims = splitMslTopLevel(item.slice(2, -1));
          if (dims.length < 1 || dims.length > 3 || dims.some((d) => d.length === 0)) { fail(ha.line, "Invalid or duplicate threadgroup size"); continue; }
          const vals = dims.map((d) => evalMslConstInt(d, intEnv, typeEnv));
          if (vals.some((v) => v !== null && v <= 0) || sizeAttributes.some((s) => branchesOverlap(s.branch, br))) fail(ha.line, "Invalid or duplicate threadgroup size");
          else sizeAttributes.push({ name: an, resolvedThreads: vals.every((v): v is number => v !== null) ? vals : null, line: ha.line, branch: br });
        } else if (an !== "kernel" && an !== "host_name") fail(ha.line, "Unsupported kernel attribute");
      }
    }

    for (const pSeg of splitMslTopLevel(def.paramTokens)) {
      if (pSeg.length === 0) continue;
      let hasSlot = false;
      const bare: MslToken[] = [];
      for (let k = 0; k < pSeg.length; k++) {
        if (pSeg[k]!.text === "[[") {
          const ln = pSeg[k]!.line, br = mergeBr(pSeg[k]!.branch), inner: MslToken[] = []; k++;
          while (k < pSeg.length && pSeg[k]!.text !== "]]") inner.push(pSeg[k++]!);
          if (pSeg[k]?.text !== "]]") { fail(ln, "Malformed attribute"); break; }
          for (const it of splitMslTopLevel(inner)) {
            const an = it[0]?.text ?? "";
            if (!an || SIZE_ATTRS.has(an)) fail(ln, "Unsupported kernel attribute");
            else if (an === "threadgroup") {
              hasSlot = true;
              const idx = it[1]?.text === "(" && it[it.length - 1]?.text === ")" ? evalMslConstInt(it.slice(2, -1), intEnv, typeEnv) : null;
              if (idx === null || idx < 0 || threadgroupSlots.some((s) => s.index === idx && branchesOverlap(s.branch, br))) fail(ln, "Invalid or duplicate threadgroup reservation");
              else {
                threadgroupSlots.push({ index: idx, line: ln, branch: br });
                const resSize = reservations[idx];
                if (!positive(resSize)) fail(ln, "Missing threadgroup reservation size");
                else byteItems.push({ bytes: resSize, alignment: 16, branch: br, line: ln });
              }
            }
          }
        } else bare.push(pSeg[k]!);
      }
      if (bare.some((x) => x.text === "threadgroup") !== hasSlot) fail(bare[0]?.line ?? callLine, "Unbound threadgroup argument");
    }

    const bt = def.bodyTokens;
    let pd = 0, atStmt = true;
    for (let k = 0; k < bt.length; k++) {
      const tk = bt[k]!;
      if (tk.text === "(") { pd++; atStmt = false; continue; }
      if (tk.text === ")") { pd = Math.max(0, pd - 1); if (pd === 0) atStmt = true; continue; }
      if (tk.text === "{" || tk.text === "}" || tk.text === ";") { atStmt = true; continue; }
      if (tk.text === "[[" || SIZE_ATTRS.has(tk.text) || tk.text === "threadgroup_imageblock") {
        fail(tk.line, tk.text === "threadgroup_imageblock" ? "Unsupported kernel syntax" : "Unsupported body attribute"); continue;
      }
      if (pd === 0 && (tk.text === "typedef" || tk.text === "using")) {
        const st: MslToken[] = []; let ad = 0, badAlias = false;
        while (k < bt.length && bt[k]!.text !== ";") {
          const cur = bt[k++]!; st.push(cur);
          if (cur.text === "<") ad++; else if (cur.text === ">") ad = Math.max(0, ad - 1); else if (cur.text === ">>") ad = Math.max(0, ad - 2);
          if (ad === 0 && (cur.text === "threadgroup" || cur.text === "threadgroup_imageblock")) badAlias = true;
        }
        if (badAlias) fail(tk.line, "Unsupported kernel syntax");
        else if (st[0]?.text === "typedef" && st.length >= 3 && st[st.length - 1]?.kind === "id") {
          const alias = st[st.length - 1]!.text; localTypes.add(alias); typeEnv.set(alias, st.slice(1, -1).map((x) => x.text).join(" "));
        } else if (st[0]?.text === "using" && st[1]?.kind === "id" && st[2]?.text === "=") {
          localTypes.add(st[1].text); typeEnv.set(st[1].text, st.slice(3).map((x) => x.text).join(" "));
        }
        atStmt = true; continue;
      }
      if (pd === 0 && atStmt && (tk.text === "constexpr" || tk.text === "const")) {
        let m = k; const st: MslToken[] = [];
        while (m < bt.length && bt[m]!.text !== ";" && bt[m]!.text !== "{") st.push(bt[m++]!);
        const eq = st.findIndex((x) => x.text === "=");
        if (eq > 0 && st[eq - 1]?.kind === "id" && !st.some((x) => x.text === "threadgroup")) {
          const v = evalMslConstInt(st.slice(eq + 1), intEnv, typeEnv);
          if (v !== null) intEnv.set(st[eq - 1]!.text, v);
        }
      }
      if (pd === 0 && atStmt && tk.text === "threadgroup") {
        const declLine = tk.line, declBr = mergeBr(tk.branch), st: MslToken[] = []; k++;
        let sbd = 0;
        while (k < bt.length && !(bt[k]!.text === ";" && sbd === 0)) {
          if (bt[k]!.text === "{") sbd++; else if (bt[k]!.text === "}") sbd = Math.max(0, sbd - 1);
          st.push(bt[k++]!);
        }
        if (bt[k]?.text !== ";") { fail(declLine, "Unsupported threadgroup allocation"); break; }
        atStmt = true;
        let ti = 0, hasAngle = false; const typeParts: string[] = [];
        while (ti < st.length && (["const", "volatile", "unsigned", "signed", "struct", "typename", "::"].includes(st[ti]!.text) || (typeParts.length === 0 && st[ti]!.kind === "id") || (typeParts[typeParts.length - 1] === "::" && st[ti]!.kind === "id") || (["const", "volatile", "unsigned", "signed", "struct", "typename"].includes(typeParts[typeParts.length - 1] ?? "") && st[ti]!.kind === "id"))) {
          typeParts.push(st[ti++]!.text);
          if (st[ti]?.text === "<") { hasAngle = true; let ad = 0; while (ti < st.length) { const s = st[ti++]!.text; typeParts.push(s); if (s === "<") ad++; else if (s === ">" && --ad <= 0) break; } }
        }
        const rawType = typeParts.filter((p) => p !== "const" && p !== "volatile" && p !== "struct" && p !== "typename").join(" ").replace(/\s*::\s*/g, "::");
        const baseId = rawType.split("<")[0]!.trim();
        for (const dSeg of splitMslTopLevel(st.slice(ti))) {
          const eqIdx = dSeg.findIndex((x) => x.text === "="), lhs = eqIdx >= 0 ? dSeg.slice(0, eqIdx) : dSeg;
          let di = 0, ptrs = 0;
          while (di < lhs.length && (lhs[di]!.text === "*" || lhs[di]!.text === "&" || lhs[di]!.text === "const" || lhs[di]!.text === "volatile")) { if (lhs[di]!.text === "*" || lhs[di]!.text === "&") ptrs++; di++; }
          const varTok = lhs[di++];
          if (!varTok || varTok.kind !== "id") { fail(declLine, "Unknown threadgroup declaration"); continue; }
          const dims: MslToken[][] = []; let badDim = false;
          while (di < lhs.length) {
            if (lhs[di]?.text !== "[") { badDim = true; break; }
            di++; const dim: MslToken[] = []; let b = 1;
            while (di < lhs.length && b > 0) { const x = lhs[di++]!; if (x.text === "[") b++; else if (x.text === "]]" && b >= 2) { b -= 2; if (b === 0) { dim.push({ ...x, text: "]" }); break; } } else if (x.text === "]" && --b === 0) break; dim.push(x); }
            if (b !== 0) { badDim = true; break; }
            dims.push(dim);
          }
          if (badDim) { fail(declLine, "Unsupported threadgroup allocation"); continue; }
          if (ptrs > 0 && dims.length === 0) continue;
          const mapped = resolveTypeAlias(rawType, typeEnv), elemBytes = ptrs > 0 ? 8 : mslTypeStorageBytes(mapped);
          const exprStr = dims.map((d) => `[${d.map((x) => x.text).join("")}]`).join("") || "[1]";
          if (elemBytes === null) {
            if (tplTypes.has(baseId) || localTypes.has(baseId) || hasAngle || baseId.includes("::")) {
              allocations.push({ name: varTok.text, typeName: mapped, bytes: null, alignment: 16, dynamic: true, expression: exprStr, line: declLine, branch: declBr });
              fail(declLine, `Dynamic or template-dependent threadgroup allocation: ${mapped} ${varTok.text}${exprStr}`);
            } else fail(declLine, "Unknown threadgroup element layout");
            continue;
          }
          let count = 1, dyn = false, invalid = false;
          for (const d of dims) {
            if (d.length === 0) { invalid = true; break; }
            const v = evalMslConstInt(d, intEnv, typeEnv);
            if (v === null) dyn = true; else if (v <= 0) { invalid = true; break; } else count *= v;
          }
          if (invalid) { fail(declLine, "Unknown threadgroup extent"); continue; }
          const bytes = dyn ? null : elemBytes * count;
          allocations.push({ name: varTok.text, typeName: ptrs > 0 ? `${mapped}*` : mapped, bytes, alignment: elemBytes, dynamic: dyn, expression: exprStr, line: declLine, branch: declBr });
          if (dyn || bytes === null) fail(declLine, `Dynamic or template-dependent threadgroup allocation: ${mapped} ${varTok.text}${exprStr}`);
          else byteItems.push({ bytes, alignment: elemBytes, branch: declBr, line: declLine });
        }
        continue;
      }
      if (tk.text !== "const" && tk.text !== "volatile" && tk.text !== "static" && tk.text !== "else") atStmt = false;
    }

    const staticThreadgroupBytes = computeMaxBranchBytes(byteItems);
    if (staticThreadgroupBytes > 32768) fail(byteItems[byteItems.length - 1]?.line ?? callLine, "Threadgroup storage exceeds 32 KiB");
    if (kernelSafe) validatedKernels.push(name);
    parsedKernels.push({ name, ...(def.templateParams !== null ? { templateName: def.name } : {}), isTemplate: def.templateParams !== null, instantiated, line: callLine, safe: kernelSafe, staticThreadgroupBytes, sizeAttributes, threadgroupSlots, allocations });
  };

  const instTargets = new Set(scanned.instantiations.map((x) => x.target));
  for (const def of scanned.primaryDefs) {
    if (def.templateParams === null || !instTargets.has(def.name)) auditOne(def, def.name, null, false, def.line, def.branch);
  }
  for (const inst of scanned.instantiations) {
    const cands = (scanned.templateMap.get(inst.target) ?? []).filter((d) => branchesOverlap(d.branch, inst.branch));
    const chosen = cands.find((d) => (d.templateParams?.length ?? 0) >= inst.args.length) ?? cands[0];
    if (!chosen) diagnostics.push({ line: inst.line, precision: "line", reason: `Unresolved kernel template: ${inst.target}`, kernel: inst.hostName });
    else auditOne(chosen, inst.hostName, inst.args, true, inst.line, inst.branch);
  }

  if (parsedKernels.length === 0 && diagnostics.length === 0) {
    if (scanned.firstSpliceLine !== null) diagnostics.push({ line: scanned.firstSpliceLine, precision: "line", reason: "Unsupported line splice" });
    else diagnostics.push({ line: 1, precision: "file", reason: "No kernel entrypoint" });
  } else if (!options?.allowUnusedMacros && !scanned.hasNonDefineDirectives && scanned.unreferencedMacros.length > 0) {
    for (const m of scanned.unreferencedMacros) diagnostics.push({ line: m.line, precision: "line", reason: `Unreferenced preprocessor macro: ${m.name}` });
  }
  const safe = diagnostics.length === 0 && validatedKernels.length > 0;
  return { safe, kernels: validatedKernels, parsedKernels, errors: diagnostics.map((d) => d.reason), diagnostics };
}

export function auditMetalLibraryLoadSafety(
  source: string,
  reservations: Readonly<Record<number, number>> = {},
  options?: MslAuditOptions,
): { safe: boolean; kernels: string[]; errors: string[] } {
  const res = auditMetalTranslationUnit(source, reservations, options);
  return { safe: res.safe, kernels: res.kernels, errors: res.errors };
}

function atLeast(version: string, floor: readonly number[]) {
  const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version);
  if (!m || m[0] !== version || m[4]?.split(".").some((x) => /^0\d+$/.test(x))) return false;
  for (let i = 0; i < floor.length; i++) {
    const part = BigInt(m[i + 1]!);
    if (part !== BigInt(floor[i]!)) return part > BigInt(floor[i]!);
  }
  return m[4] === undefined;
}
export function compatibleDependencies(swift: string, lm: string, mlx: string) {
  return atLeast(swift, [0, 33, 0]) && atLeast(lm, [3, 33, 0]) && atLeast(mlx, [0, 32, 5]);
}

export const MultimodalEmbeddingFactory = {
  text: "token-ids", image: "pixel-values", audio: "waveform", video: "frame-sequence",
} as const;
export function validateEmbedding(modality: string, input: string, dimension: number, vector: readonly number[]) {
  if (!Object.hasOwn(MultimodalEmbeddingFactory, modality) ||
    MultimodalEmbeddingFactory[modality as keyof typeof MultimodalEmbeddingFactory] !== input ||
    !positive(dimension) || vector.length !== dimension) return false;
  let squared = 0;
  for (const n of vector) {
    if (!Number.isFinite(n)) return false;
    squared += n * n;
  }
  return Math.abs(Math.sqrt(squared) - 1) <= 1e-5;
}

export const syncManifests = {
  lfm3_vl: { backend: "metal", prefixes: ["vision_tower.", "language_model."] },
  sensenova_loop: { backend: "mlx-affine", prefixes: ["model.layers.", "model.embed_tokens."] },
  lfm2_dspark: { backend: "mlx", prefixes: ["layers.", "fc.", "markov_head.", "confidence_head."] },
  nemotron_h_puzzle: { backend: "mlx", prefixes: ["backbone.layers.", "backbone.embeddings."] },
  diffusion_gemma: { backend: "mlx", prefixes: ["model.layers.", "model.embed_tokens."] },
};
export function admitSyncManifest(modelType: string, backend: string, keys: readonly string[], config: {
  checkpointModelType?: string; architecture?: string;
  visionWidth?: number; loopCount?: number; groupSize?: number; bits?: number;
}) {
  if (!Object.hasOwn(syncManifests, modelType)) return false;
  const p = syncManifests[modelType as keyof typeof syncManifests];
  if (p.backend !== backend || !p.prefixes.every((prefix) => keys.some((k) => k.startsWith(prefix) && k.length > prefix.length))) return false;
  if (modelType === "lfm3_vl") return positive(config.visionWidth);
  if (modelType === "sensenova_loop") return positive(config.loopCount) && config.loopCount > 1 &&
    [4, 8].includes(config.bits ?? 0) && [32, 64, 128].includes(config.groupSize ?? 0) &&
    keys.some((k) => k.endsWith(".weight") && [".scales", ".biases"].every((s) => keys.includes(k.slice(0, -7) + s)));
  if (modelType === "lfm2_dspark") return config.checkpointModelType === "qwen3" && config.architecture === "Lfm2DSparkDraftModel";
  return true;
}

export interface DrafterConfig {
  vocabSize: number; hiddenSize: number; heads: number; kvHeads: number; dtype: string;
  quantization: "none" | "affine"; bits: number; groupSize: number;
  ropeTheta: number; ropeDimension: number; tieEmbeddings: boolean; draftHorizon: number;
}
function validConfig(c: DrafterConfig) {
  return [c.vocabSize, c.hiddenSize, c.heads, c.kvHeads, c.ropeDimension, c.draftHorizon].every(positive) &&
    c.hiddenSize % c.heads === 0 && c.heads % c.kvHeads === 0 && c.ropeDimension <= c.hiddenSize / c.heads &&
    c.ropeDimension % 2 === 0 && Number.isFinite(c.ropeTheta) && c.ropeTheta > 0 &&
    ["float16", "bfloat16", "float32"].includes(c.dtype) && typeof c.tieEmbeddings === "boolean" &&
    ((c.quantization === "none" && c.bits === 0 && c.groupSize === 0) ||
     (c.quantization === "affine" && [2, 4, 8].includes(c.bits) && [32, 64, 128].includes(c.groupSize) && c.hiddenSize % c.groupSize === 0));
}
export function validateMTPDrafterCompatibility(target: DrafterConfig, draft: DrafterConfig) {
  const aligned = ["vocabSize", "hiddenSize", "heads", "kvHeads", "dtype", "quantization", "bits", "groupSize",
    "ropeTheta", "ropeDimension", "tieEmbeddings"] as const;
  return validConfig(target) && validConfig(draft) && draft.draftHorizon <= target.draftHorizon &&
    aligned.every((key) => target[key] === draft[key]);
}
