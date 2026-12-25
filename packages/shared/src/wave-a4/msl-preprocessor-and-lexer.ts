// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

export interface MslBranchCoord { readonly forkId: number; readonly arm: number }
export interface MslToken { readonly text: string; readonly line: number; readonly kind: "id" | "num" | "str" | "punct"; readonly branch: readonly MslBranchCoord[] }
export interface MslDiagnostic { readonly line: number; readonly precision: "line" | "file"; readonly reason: string; readonly kernel?: string }
export interface MslTemplateParam { readonly name: string; readonly isType: boolean; readonly defaultTokens: readonly MslToken[] }
export interface MslRawKernelDef { readonly name: string; readonly line: number; readonly branch: readonly MslBranchCoord[]; readonly templateParams: readonly MslTemplateParam[] | null; readonly headerAttrs: readonly { readonly tokens: readonly MslToken[]; readonly line: number; readonly branch: readonly MslBranchCoord[] }[]; readonly paramTokens: readonly MslToken[]; readonly bodyTokens: readonly MslToken[] }
export interface MslKernelInstantiation { readonly hostName: string; readonly target: string; readonly args: readonly (readonly MslToken[])[]; readonly line: number; readonly branch: readonly MslBranchCoord[] }
export type MslIncludeResolver = (specifier: string, fromPath?: string) => { readonly path: string; readonly content: string } | undefined;
export interface MslPreprocessOptions { readonly filePath?: string; readonly resolveInclude?: MslIncludeResolver }
interface MacroDef { readonly params: readonly string[] | null; readonly variadic: boolean; readonly body: readonly MslToken[]; readonly line: number }

const SCALAR_BYTES: Record<string, number> = {};
for (const [sz, names] of [[1, "bool,char,uchar,int8_t,uint8_t"], [2, "short,ushort,int16_t,uint16_t,half,float16_t,bfloat,bfloat16_t,ggml_half"], [4, "int,uint,int32_t,uint32_t,float,ggml_half2,atomic_int,atomic_uint"], [8, "long,ulong,int64_t,uint64_t,size_t,ptrdiff_t,intptr_t,uintptr_t,complex64_t,atomic_ulong"]] as const) for (const k of names.split(",")) SCALAR_BYTES[k] = sz;
const BIN_PREC: Readonly<Record<string, number>> = { "||": 1, "&&": 2, "|": 3, "^": 4, "&": 5, "==": 6, "!=": 6, "<": 7, "<=": 7, ">": 7, ">=": 7, "<<": 8, ">>": 8, "+": 9, "-": 9, "*": 10, "/": 10, "%": 10 };
const BIN_OPS: Readonly<Record<string, (a: number, b: number) => number | null>> = { "*": (a, b) => a * b, "/": (a, b) => (b === 0 ? null : Math.trunc(a / b)), "%": (a, b) => (b === 0 ? null : a % b), "+": (a, b) => a + b, "-": (a, b) => a - b, "<<": (a, b) => a << b, ">>": (a, b) => a >> b, "<": (a, b) => Number(a < b), "<=": (a, b) => Number(a <= b), ">": (a, b) => Number(a > b), ">=": (a, b) => Number(a >= b), "==": (a, b) => Number(a === b), "!=": (a, b) => Number(a !== b), "&": (a, b) => a & b, "^": (a, b) => a ^ b, "|": (a, b) => a | b, "&&": (a, b) => Number(a !== 0 && b !== 0), "||": (a, b) => Number(a !== 0 || b !== 0) };

export function branchesOverlap(left: readonly MslBranchCoord[], right: readonly MslBranchCoord[]): boolean {
  for (const a of left) for (const b of right) if (a.forkId === b.forkId && a.arm !== b.arm) return false;
  return true;
}
export function resolveTypeAlias(raw: string, typeEnv: ReadonlyMap<string, string>): string {
  let cur = raw.trim(); for (let hop = 0; hop < 6 && typeEnv.has(cur); hop++) cur = typeEnv.get(cur)!.trim(); return cur;
}
export function mslTypeStorageBytes(rawType: string): number | null {
  const c = rawType.replace(/\b(?:const|volatile|metal::)\b/g, "").replace(/\s+/g, " ").trim();
  const n = c === "signed char" ? "char" : c === "unsigned char" ? "uchar" : c === "unsigned short" ? "ushort" : c === "unsigned int" || c === "unsigned" ? "uint" : c === "unsigned long" ? "ulong" : c;
  if (Object.hasOwn(SCALAR_BYTES, n)) return SCALAR_BYTES[n]!;
  const cplx = /^complex_t\s*<\s*([A-Za-z_]\w*)\s*>$/.exec(n), tplVec = /^vec\s*<\s*([A-Za-z_]\w*)\s*,\s*([1234])\s*>$/.exec(n);
  if (cplx && Object.hasOwn(SCALAR_BYTES, cplx[1]!)) return SCALAR_BYTES[cplx[1]!]! * 2;
  if (tplVec && Object.hasOwn(SCALAR_BYTES, tplVec[1]!)) return SCALAR_BYTES[tplVec[1]!]! * (tplVec[2] === "3" ? 4 : Number(tplVec[2]));
  const pk = /^packed_(bool|char|uchar|short|ushort|half|bfloat|int|uint|float|long|ulong)([234])$/.exec(n), vec = /^(bool|char|uchar|short|ushort|half|bfloat|int|uint|float|long|ulong)([234])$/.exec(n), mat = /^(half|bfloat|float)([234])x([234])$/.exec(n);
  if (pk) return SCALAR_BYTES[pk[1]!]! * Number(pk[2]);
  if (vec) return SCALAR_BYTES[vec[1]!]! * (vec[2] === "3" ? 4 : Number(vec[2]));
  return mat ? SCALAR_BYTES[mat[1]!]! * Number(mat[2]) * (mat[3] === "3" ? 4 : Number(mat[3])) : null;
}

export function evalMslConstInt(tokens: readonly MslToken[], intEnv: ReadonlyMap<string, number>, typeEnv: ReadonlyMap<string, string> = new Map()): number | null {
  let pos = 0;
  const parsePrec = (minPrec: number): number | null => {
    let lhs = parsePrimary();
    while (lhs !== null && pos < tokens.length) {
      const op = tokens[pos]!.text, prec = BIN_PREC[op];
      if (prec === undefined || prec < minPrec) break;
      pos++; const rhs = parsePrec(prec + 1); lhs = rhs === null ? null : BIN_OPS[op]!(lhs, rhs);
    }
    if (lhs !== null && minPrec <= 1 && tokens[pos]?.text === "?") {
      pos++; const t = parsePrec(1); if (t === null || tokens[pos++]?.text !== ":") return null;
      const f = parsePrec(1); return f === null ? null : lhs !== 0 ? t : f;
    }
    return lhs;
  };
  const parsePrimary = (): number | null => {
    const tok = tokens[pos];
    if (!tok) return null;
    if (tok.text === "+" || tok.text === "-" || tok.text === "!" || tok.text === "~") {
      pos++; const v = parsePrimary(); return v === null ? null : tok.text === "+" ? v : tok.text === "-" ? -v : tok.text === "!" ? Number(v === 0) : ~v;
    }
    if (tok.text === "sizeof" && tokens[pos + 1]?.text === "(") {
      pos += 2; const inner: string[] = []; while (pos < tokens.length && tokens[pos]!.text !== ")") inner.push(tokens[pos++]!.text);
      return tokens[pos++]?.text === ")" ? mslTypeStorageBytes(resolveTypeAlias(inner.join(" "), typeEnv)) : null;
    }
    if (tok.text === "static_cast" && tokens[pos + 1]?.text === "<") {
      pos += 2; let d = 1; while (pos < tokens.length && d > 0) { const s = tokens[pos++]!.text; if (s === "<") d++; else if (s === ">") d--; }
      return tokens[pos]?.text === "(" ? parsePrimary() : null;
    }
    if (tok.text === "(") {
      pos++; if (tokens[pos] && mslTypeStorageBytes(resolveTypeAlias(tokens[pos]!.text, typeEnv)) !== null && tokens[pos + 1]?.text === ")") { pos += 2; return parsePrimary(); }
      const v = parsePrec(1); return tokens[pos++]?.text === ")" ? v : null;
    }
    pos++;
    if (tok.text === "true" || tok.text === "false") return Number(tok.text === "true");
    if (tok.kind === "num") { const s = tok.text.replace(/'/g, "").replace(/[uUlL]+$/, ""); return /^(?:0[xX][0-9a-fA-F]+|0[bB][01]+|\d+)$/.test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : null; }
    return tok.kind === "id" && tokens[pos]?.text !== "::" ? (intEnv.get(tok.text) ?? null) : null;
  };
  const v = parsePrec(1);
  return v !== null && pos === tokens.length && Number.isSafeInteger(v) ? v : null;
}

function spliceAndClean(source: string) {
  const sChars: string[] = [], sLines: number[] = [], diagnostics: MslDiagnostic[] = [];
  let line = 1, firstSpliceLine: number | null = null;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === "\\" && (source[i + 1] === "\n" || source[i + 1] === "\r")) { firstSpliceLine ??= line; i += source[i + 1] === "\r" && source[i + 2] === "\n" ? 2 : 1; line++; }
    else if (ch === "\r" || ch === "\n") { if (ch === "\r" && source[i + 1] === "\n") i++; sChars.push("\n"); sLines.push(line++); }
    else { sChars.push(ch); sLines.push(line); }
  }
  sLines.push(line);
  const s = sChars.join(""), cChars: string[] = [], cLines: number[] = [];
  let atStart = true, skipQuotes = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!, ln = sLines[i]!;
    if (ch === "/" && s[i + 1] === "/") { while (i < s.length && s[i] !== "\n") i++; i--; continue; }
    if (ch === "/" && s[i + 1] === "*") {
      const end = s.indexOf("*/", i + 2);
      if (end < 0) { diagnostics.push({ line: ln, precision: "line", reason: "Unterminated comment" }); break; }
      cChars.push(" "); cLines.push(ln); i = end + 1; continue;
    }
    if ((ch === '"' || ch === "'") && !skipQuotes && !(ch === "'" && i > 0 && /\w/.test(s[i - 1]!) && /\w/.test(s[i + 1] ?? ""))) {
      let j = i + 1; while (j < s.length && s[j] !== "\n" && s[j] !== ch) j += s[j] === "\\" ? 2 : 1;
      if (s[j] !== ch) { diagnostics.push({ line: ln, precision: "line", reason: "Unterminated literal" }); break; }
      for (let k = i; k <= j; k++) { cChars.push(s[k]!); cLines.push(sLines[k]!); }
      i = j; atStart = false; continue;
    }
    cChars.push(ch); cLines.push(ln);
    if (ch === "\n") { atStart = true; skipQuotes = false; }
    else if (ch !== " " && ch !== "\t") { if (atStart && ch === "#" && /^\s*(?:error|warning)\b/.test(s.slice(i + 1, i + 24))) skipQuotes = true; atStart = false; }
  }
  cLines.push(line);
  return { cleaned: cChars.join(""), lines: cLines, firstSpliceLine, diagnostics };
}

const TOKEN_RE = /\s+|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\[\[|\]\]|::|##|\.\.\.|<<|>>|<=|>=|==|!=|&&|\|\||->|0[xX][0-9a-fA-F']+[uUlL]*|0[bB][01']+[uUlL]*|\d[\d'.eE+-]*[fFhHuUlL]*|[A-Za-z_]\w*|[\s\S]/gy;
function lexLine(text: string, lineMap: readonly number[], base: number, branch: readonly MslBranchCoord[]): MslToken[] {
  const out: MslToken[] = []; TOKEN_RE.lastIndex = 0;
  for (const m of text.matchAll(TOKEN_RE)) {
    const s = m[0];
    if (!/^\s/.test(s)) out.push({ text: s, line: lineMap[base + (m.index ?? 0)] ?? 1, kind: /^["']/.test(s) ? "str" : /^[A-Za-z_]/.test(s) ? "id" : /^\d/.test(s) ? "num" : "punct", branch });
  }
  return out;
}

function expandMacros(input: readonly MslToken[], macros: ReadonlyMap<string, MacroDef>, ref: Set<string>, exp: ReadonlySet<string>, depth = 0): MslToken[] {
  if (depth > 24) return [...input];
  const out: MslToken[] = [];
  for (let i = 0; i < input.length; i++) {
    const tok = input[i]!, def = tok.kind === "id" && !exp.has(tok.text) ? macros.get(tok.text) : undefined;
    if (!def) { out.push(tok); continue; }
    if (def.params === null) {
      ref.add(tok.text);
      for (const t of expandMacros(def.body, macros, ref, new Set(exp).add(tok.text), depth + 1)) out.push({ ...t, line: tok.line, branch: tok.branch });
      continue;
    }
    if (input[i + 1]?.text !== "(") { out.push(tok); continue; }
    ref.add(tok.text);
    const args: MslToken[][] = [[]]; let j = i + 2, pd = 1;
    for (; j < input.length && pd > 0; j++) {
      const t = input[j]!;
      if (t.text === "(") pd++; else if (t.text === ")" && --pd === 0) break;
      if (t.text === "," && pd === 1) args.push([]); else args[args.length - 1]!.push(t);
    }
    if (pd !== 0) { out.push(tok); continue; }
    i = j;
    const argMap = new Map<string, MslToken[]>(); def.params.forEach((p, idx) => argMap.set(p, args[idx] ?? []));
    if (def.variadic) {
      const va: MslToken[] = []; args.slice(def.params.length).forEach((c, idx) => { if (idx > 0) va.push({ text: ",", line: tok.line, kind: "punct", branch: tok.branch }); va.push(...c); });
      argMap.set("__VA_ARGS__", va);
    }
    const sub: MslToken[] = [];
    for (let k = 0; k < def.body.length; k++) {
      const b = def.body[k]!;
      if (b.text === "#" && def.body[k + 1] && argMap.has(def.body[k + 1]!.text)) sub.push({ text: JSON.stringify(argMap.get(def.body[++k]!.text)!.map((x) => x.text).join("")), line: tok.line, kind: "str", branch: tok.branch });
      else if (b.text === "##" && sub.length > 0 && def.body[k + 1]) {
        const prev = sub.pop()!, nxt = def.body[++k]!, pasted = prev.text + (argMap.has(nxt.text) ? argMap.get(nxt.text)!.map((x) => x.text).join("") : nxt.text);
        sub.push({ text: pasted, line: tok.line, kind: /^[A-Za-z_]/.test(pasted) ? "id" : /^\d/.test(pasted) ? "num" : "punct", branch: tok.branch });
      } else if (argMap.has(b.text)) sub.push(...expandMacros(argMap.get(b.text)!, macros, ref, exp, depth + 1));
      else sub.push(b);
    }
    for (const t of expandMacros(sub, macros, ref, new Set(exp).add(tok.text), depth + 1)) out.push({ ...t, line: tok.line, branch: tok.branch });
  }
  const merged: MslToken[] = [];
  for (const t of out) {
    const p = merged[merged.length - 1];
    if (p && p.kind === "str" && t.kind === "str" && p.text.startsWith('"') && t.text.startsWith('"')) merged[merged.length - 1] = { ...p, text: `"${p.text.slice(1, -1)}${t.text.slice(1, -1)}"` };
    else merged.push(t);
  }
  return merged;
}

function evalCond(raw: readonly MslToken[], macros: ReadonlyMap<string, MacroDef>, undef: ReadonlySet<string>, ref: Set<string>): boolean | "unknown" {
  let unknown = false; const res: MslToken[] = [];
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i]!;
    if (t.text !== "defined") { res.push(t); continue; }
    const p = raw[i + 1]?.text === "(", id = raw[p ? i + 2 : i + 1];
    if (!id || id.kind !== "id") return "unknown";
    ref.add(id.text); i += p && raw[i + 3]?.text === ")" ? 3 : 1;
    if (macros.has(id.text) || undef.has(id.text)) res.push({ ...t, text: macros.has(id.text) ? "1" : "0", kind: "num" });
    else { unknown = true; res.push({ ...t, text: "__U__", kind: "id" }); }
  }
  const exp = expandMacros(res, macros, ref, new Set());
  if (!unknown && !exp.some((t) => t.kind === "id" && t.text !== "true" && t.text !== "false")) { const v = evalMslConstInt(exp, new Map()); return v === null ? "unknown" : v !== 0; }
  for (let i = 0; i < exp.length; i++) {
    if (exp[i]?.text === "&&" && evalMslConstInt(exp.slice(0, i), new Map()) === 0) return false;
    if (exp[i]?.text === "||") { const v = evalMslConstInt(exp.slice(0, i), new Map()); if (v !== null && v !== 0) return true; }
  }
  return "unknown";
}

export function preprocessAndLexMsl(source: string, options?: MslPreprocessOptions) {
  const mkNum = (text: string): MslToken[] => [{ text, line: 0, kind: "num", branch: [] }];
  const macros = new Map<string, MacroDef>([["__METAL__", { params: null, variadic: false, body: mkNum("1"), line: 0 }], ["__cplusplus", { params: null, variadic: false, body: mkNum("201402"), line: 0 }], ["__METAL_VERSION__", { params: null, variadic: false, body: mkNum("320"), line: 0 }]]);
  const defined = new Map<string, number>(), ref = new Set<string>(), undef = new Set<string>(), seenInc = new Set<string>(options?.filePath ? [options.filePath] : []);
  const diagnostics: MslDiagnostic[] = [], tokens: MslToken[] = [], includedTokens: MslToken[] = [];
  let forks = 0, hasNonDefineDirectives = false, firstSpliceLine: number | null = null;
  const run = (content: string, fromPath: string | undefined, primary: boolean, depth: number) => {
    const { cleaned, lines, firstSpliceLine: sp, diagnostics: diags } = spliceAndClean(content);
    if (primary) { firstSpliceLine = sp; diagnostics.push(...diags); }
    const stack: { forkId: number; arm: number; line: number; pDead: boolean; dead: boolean; hit: boolean; elseSeen: boolean }[] = [];
    let off = 0;
    for (const rawLine of cleaned.split("\n")) {
      const start = off; off += rawLine.length + 1;
      const dead = stack.some((f) => f.dead), branch = stack.map((f) => ({ forkId: f.forkId, arm: f.arm }));
      const dm = /^(\s*)#(\s*)([A-Za-z_]\w*)?(.*)$/.exec(rawLine);
      if (!dm) { if (!dead) (primary ? tokens : includedTokens).push(...expandMacros(lexLine(rawLine, lines, start, branch), macros, ref, new Set())); continue; }
      const dir = dm[3] ?? "", rest = dm[4] ?? "", ln = lines[start + dm[1]!.length] ?? 1, rBase = start + dm[1]!.length + 1 + dm[2]!.length + dir.length;
      if (!dir) continue;
      if (dir !== "define" && primary) hasNonDefineDirectives = true;
      if (dir === "ifdef" || dir === "ifndef" || dir === "if") {
        const ct = lexLine(rest, lines, rBase, branch), id = ct[0]?.text;
        const r = dead ? false : (dir === "ifdef" || dir === "ifndef") ? (id && ref.add(id), !id ? false : macros.has(id) ? dir === "ifdef" : undef.has(id) ? dir === "ifndef" : "unknown") : evalCond(ct, macros, undef, ref);
        stack.push({ forkId: ++forks, arm: 0, line: ln, pDead: dead, dead: dead || r === false, hit: r === true, elseSeen: false });
      } else if (dir === "elif" || dir === "else") {
        const top = stack[stack.length - 1];
        if (!top || top.elseSeen) { if (primary) diagnostics.push({ line: ln, precision: "line", reason: "Unmatched preprocessor directive" }); continue; }
        top.arm++;
        if (dir === "else") { top.elseSeen = true; top.dead = top.pDead || top.hit; }
        else if (top.pDead || top.hit) top.dead = true;
        else { const r = evalCond(lexLine(rest, lines, rBase, branch), macros, undef, ref); top.dead = r === false; if (r === true) top.hit = true; }
      } else if (dir === "endif") {
        if (!stack.pop() && primary) diagnostics.push({ line: ln, precision: "line", reason: "Unmatched preprocessor directive" });
      } else if (!dead && dir === "define") {
        const m = /^\s+([A-Za-z_]\w*)(\([^)]*\))?(.*)$/.exec(rest); if (!m) continue;
        const name = m[1]!, rp = m[2], bodyStr = m[3] ?? "", rawParts = rp === undefined ? null : rp.slice(1, -1).split(",").map((s) => s.trim()).filter(Boolean);
        macros.set(name, { params: rawParts ? rawParts.filter((s) => s !== "...") : null, variadic: Boolean(rawParts?.includes("...")), body: lexLine(bodyStr, lines, rBase + rest.length - bodyStr.length, branch), line: ln });
        undef.delete(name); if (primary && !defined.has(name)) defined.set(name, ln);
      } else if (!dead && dir === "undef") {
        const id = /^\s+([A-Za-z_]\w*)/.exec(rest)?.[1]; if (id) { ref.add(id); macros.delete(id); undef.add(id); }
      } else if (!dead && dir === "include" && depth < 12 && options?.resolveInclude) {
        const q = /^\s*"([^"]+)"/.exec(rest)?.[1], inc = q ? options.resolveInclude(q, fromPath) : undefined;
        if (inc && !seenInc.has(inc.path)) { seenInc.add(inc.path); run(inc.content, inc.path, false, depth + 1); }
      }
    }
    if (stack.length > 0 && primary) diagnostics.push({ line: stack[stack.length - 1]!.line, precision: "line", reason: "Unterminated preprocessor conditional" });
  };
  run(source, options?.filePath, true, 0);
  const unreferencedMacros = [...defined.entries()].filter(([k]) => !ref.has(k)).map(([name, line]) => ({ name, line }));
  return { tokens, includedTokens, diagnostics, firstSpliceLine, hasNonDefineDirectives, unreferencedMacros };
}

export function splitMslTopLevel(tokens: readonly MslToken[], sep = ","): MslToken[][] {
  const parts: MslToken[][] = [[]]; let pd = 0, bd = 0, ad = 0;
  for (const t of tokens) {
    if (t.text === "(") pd++; else if (t.text === ")") pd = Math.max(0, pd - 1);
    else if (t.text === "[" || t.text === "[[") bd++; else if (t.text === "]" || t.text === "]]") bd = Math.max(0, bd - 1);
    else if (pd === 0 && bd === 0 && t.text === "<") ad++; else if (pd === 0 && bd === 0 && t.text === ">") ad = Math.max(0, ad - 1);
    else if (pd === 0 && bd === 0 && ad > 0 && t.text === ">>") ad = Math.max(0, ad - 2);
    if (t.text === sep && pd === 0 && bd === 0 && ad === 0) parts.push([]); else parts[parts.length - 1]!.push(t);
  }
  return parts;
}

function parseExplicitInstantiation(stmt: readonly MslToken[], line: number, branch: readonly MslBranchCoord[]): MslKernelInstantiation | null {
  let hostName = ""; const stripped: MslToken[] = [];
  for (let k = 0; k < stmt.length; k++) {
    if (stmt[k]!.text === "[[") {
      const aToks: MslToken[] = []; k++; while (k < stmt.length && stmt[k]!.text !== "]]") aToks.push(stmt[k++]!);
      for (const it of splitMslTopLevel(aToks)) if (it[0]?.text === "host_name" && it[2]?.kind === "str") hostName = it[2].text.slice(1, -1);
    } else if (stmt[k]!.text === "decltype" && stmt[k + 1]?.text === "(") {
      k += 2; let d = 1; while (k < stmt.length && d > 0) { if (stmt[k]!.text === "(") d++; else if (stmt[k]!.text === ")") d--; k++; } k--;
    } else stripped.push(stmt[k]!);
  }
  if (stripped[stripped.length - 1]?.text === ")") { let d = 0; while (stripped.length > 0) { const p = stripped.pop()!; if (p.text === ")") d++; else if (p.text === "(" && --d === 0) break; } }
  let args: MslToken[][] = [];
  if (stripped[stripped.length - 1]?.text === ">" || stripped[stripped.length - 1]?.text === ">>") {
    const close = stripped.pop()!, ang: MslToken[] = []; let ad = close.text === ">>" ? 2 : 1;
    if (ad === 2) ang.unshift({ ...close, text: ">" });
    while (stripped.length > 0 && ad > 0) { const p = stripped.pop()!; if (p.text === ">") ad++; else if (p.text === ">>") ad += 2; else if (p.text === "<" && --ad <= 0) break; ang.unshift(p); }
    args = splitMslTopLevel(ang).filter((p) => p.length > 0);
  }
  const target = stripped[stripped.length - 1]?.text;
  return hostName && target ? { hostName, target, args, line, branch } : null;
}

export function scanMslDeclarations(source: string, options?: MslPreprocessOptions) {
  const pre = preprocessAndLexMsl(source, options), diagnostics: MslDiagnostic[] = [...pre.diagnostics];
  const globalInts = new Map<string, number>(), globalAliases = new Map<string, string>(), knownTypes = new Set<string>();
  const templateMap = new Map<string, MslRawKernelDef[]>(), primaryDefs: MslRawKernelDef[] = [], instantiations: MslKernelInstantiation[] = [];
  const scan = (toks: readonly MslToken[], primary: boolean) => {
    let i = 0;
    const readAttrs = () => {
      const attrs: { tokens: MslToken[]; line: number; branch: readonly MslBranchCoord[] }[] = [];
      while (toks[i]?.text === "[[") {
        const s = toks[i++]!, inner: MslToken[] = []; while (i < toks.length && toks[i]!.text !== "]]") inner.push(toks[i++]!);
        if (toks[i]?.text !== "]]") { if (primary) diagnostics.push({ line: s.line, precision: "line", reason: "Unterminated kernel attribute" }); return null; }
        i++; attrs.push({ tokens: inner, line: s.line, branch: s.branch });
      }
      return attrs;
    };
    while (i < toks.length) {
      const t0 = toks[i]!;
      if (t0.text === ";" || t0.text === "}") { i++; continue; }
      if (t0.text === "namespace") { while (i < toks.length && toks[i]!.text !== "{" && toks[i]!.text !== ";") i++; if (toks[i]?.text === "{") i++; continue; }
      if (t0.text === "instantiate_kernel" && toks[i + 1]?.text === "(") {
        i += 2; const inner: MslToken[] = []; let pd = 1; while (i < toks.length && pd > 0) { const x = toks[i++]!; if (x.text === "(") pd++; else if (x.text === ")" && --pd === 0) break; inner.push(x); }
        const parts = splitMslTopLevel(inner), hn = parts[0]?.[0]?.text, tg = parts[1]?.[0]?.text;
        if (primary && hn?.startsWith('"') && tg) instantiations.push({ hostName: hn.slice(1, -1), target: tg, args: parts.slice(2).filter((p) => p.length > 0), line: t0.line, branch: t0.branch });
        continue;
      }
      if (t0.text === "template" && toks[i + 1]?.text === "[[") {
        i++; const stmt: MslToken[] = []; let pd = 0, bd = 0;
        while (i < toks.length) { const x = toks[i++]!; if (x.text === "(") pd++; else if (x.text === ")") pd = Math.max(0, pd - 1); else if (x.text === "[" || x.text === "[[") bd++; else if (x.text === "]" || x.text === "]]") bd = Math.max(0, bd - 1); if (x.text === ";" && pd === 0 && bd === 0) break; stmt.push(x); }
        const parsed = primary ? parseExplicitInstantiation(stmt, t0.line, t0.branch) : null;
        if (parsed) instantiations.push(parsed);
        continue;
      }
      let tplParams: MslTemplateParam[] | null = null;
      if (t0.text === "template" && toks[i + 1]?.text === "<") {
        i += 2; const rawTpl: MslToken[] = []; let ad = 1, pd = 0;
        while (i < toks.length && ad > 0) {
          const t = toks[i++]!;
          if (t.text === "(") pd++; else if (t.text === ")") pd = Math.max(0, pd - 1);
          else if (pd === 0 && t.text === "<") ad++; else if (pd === 0 && t.text === ">" && --ad === 0) break;
          else if (pd === 0 && t.text === ">>") { ad -= 2; if (ad <= 0) { if (ad === -1) rawTpl.push({ ...t, text: ">" }); break; } }
          rawTpl.push(t);
        }
        if (ad > 0) { if (primary) diagnostics.push({ line: t0.line, precision: "line", reason: "Unterminated template header" }); break; }
        tplParams = rawTpl.length === 0 ? [] : splitMslTopLevel(rawTpl).map((seg) => {
          const eq = seg.findIndex((x) => x.text === "="), decl = eq >= 0 ? seg.slice(0, eq) : seg, fp = decl.findIndex((x, idx) => x.text === "*" && decl[idx - 1]?.text === "(" && decl[idx + 1]?.kind === "id");
          return { name: fp >= 0 ? decl[fp + 1]!.text : (decl[decl.length - 1]?.text ?? ""), isType: decl[0]?.text === "typename" || decl[0]?.text === "class", defaultTokens: eq >= 0 ? seg.slice(eq + 1) : [] };
        });
      }
      const save = i, preAttrs = readAttrs();
      if (preAttrs === null) break;
      const kwKernel = toks[i]?.text === "kernel";
      if (kwKernel || preAttrs.some((a) => splitMslTopLevel(a.tokens).some((it) => it[0]?.text === "kernel"))) {
        const kLine = preAttrs[0]?.line ?? toks[i]!.line, kBranch = toks[i]!.branch;
        if (kwKernel) i++;
        const midAttrs = readAttrs(); if (midAttrs === null) break;
        if (toks[i]?.text !== "void") { if (primary) diagnostics.push({ line: kLine, precision: "line", reason: "Unsupported translation unit" }); continue; }
        i++; const nameTok = toks[i++];
        if (!nameTok || nameTok.kind !== "id" || toks[i]?.text !== "(") { if (primary) diagnostics.push({ line: kLine, precision: "line", reason: "Invalid or duplicate kernel owner" }); continue; }
        i++; const paramTokens: MslToken[] = []; let pd = 1, bad = false;
        while (i < toks.length && pd > 0) { const x = toks[i++]!; if (x.text === "{" || (pd === 1 && (x.text === ";" || x.text === "kernel"))) { bad = true; break; } if (x.text === "(") pd++; else if (x.text === ")" && --pd === 0) break; paramTokens.push(x); }
        if (bad || pd !== 0) { if (primary) diagnostics.push({ line: kLine, precision: "line", reason: bad ? "Unsupported kernel syntax" : "Unterminated kernel" }); continue; }
        const postAttrs = readAttrs(); if (postAttrs === null) break;
        if (toks[i]?.text === ";") { if (primary) diagnostics.push({ line: kLine, precision: "line", reason: "Unsupported kernel syntax" }); i++; continue; }
        if (toks[i]?.text !== "{") { if (primary) diagnostics.push({ line: kLine, precision: "line", reason: "Unterminated kernel" }); continue; }
        i++; const bodyTokens: MslToken[] = [], stk = ["}"], open: Record<string, string> = { "(": ")", "[": "]", "[[": "]]", "{": "}" };
        let unbal = false;
        while (i < toks.length && stk.length > 0) {
          const x = toks[i++]!;
          if (Object.hasOwn(open, x.text)) stk.push(open[x.text]!);
          else if (x.text === "]]" && stk[stk.length - 1] === "]" && stk[stk.length - 2] === "]") { stk.pop(); stk.pop(); }
          else if (x.text === ")" || x.text === "]" || x.text === "]]" || x.text === "}") {
            if (stk.pop() !== x.text) { if (primary) diagnostics.push({ line: x.line, precision: "line", reason: "Unbalanced kernel", kernel: nameTok.text }); unbal = true; break; }
            if (stk.length === 0) break;
          }
          bodyTokens.push(x);
        }
        if (!unbal && stk.length > 0) { if (primary) diagnostics.push({ line: kLine, precision: "line", reason: "Unterminated kernel", kernel: nameTok.text }); break; }
        if (!unbal) {
          const rawDef: MslRawKernelDef = { name: nameTok.text, line: kLine, branch: kBranch, templateParams: tplParams, headerAttrs: [...preAttrs, ...midAttrs, ...postAttrs], paramTokens, bodyTokens };
          if (tplParams !== null) { const list = templateMap.get(rawDef.name) ?? []; list.push(rawDef); templateMap.set(rawDef.name, list); }
          if (primary) primaryDefs.push(rawDef);
        }
        continue;
      }
      i = save; const cur = toks[i]!;
      if ((cur.text === "struct" || cur.text === "union" || cur.text === "enum") && toks[i + 1]?.kind === "id") knownTypes.add(toks[i + 1]!.text);
      const stmt: MslToken[] = []; let bd = 0;
      while (i < toks.length) { const x = toks[i++]!; if (x.text === "{") bd++; else if (x.text === "}") { if (--bd <= 0) { if (toks[i]?.text === ";") i++; break; } } else if (x.text === ";" && bd === 0) break; stmt.push(x); }
      if (stmt[0]?.text === "typedef" && stmt.length >= 3 && stmt[stmt.length - 1]?.kind === "id") {
        const alias = stmt[stmt.length - 1]!.text; knownTypes.add(alias);
        if (!stmt.some((x) => x.text === "(" || x.text === "{")) globalAliases.set(alias, stmt.slice(1, -1).map((x) => x.text).join(" "));
      } else if (stmt[0]?.text === "using" && stmt[1]?.kind === "id" && stmt[2]?.text === "=") {
        knownTypes.add(stmt[1].text); globalAliases.set(stmt[1].text, stmt.slice(3).map((x) => x.text).join(" "));
      } else if (!stmt.some((x) => x.text === "function_constant") && stmt.some((x) => x.text === "constexpr" || x.text === "constant" || x.text === "const")) {
        const eq = stmt.findIndex((x) => x.text === "="), idTok = eq > 0 ? stmt[eq - 1] : undefined;
        if (idTok?.kind === "id") { const v = evalMslConstInt(stmt.slice(eq + 1), globalInts, globalAliases); if (v !== null) globalInts.set(idTok.text, v); }
      }
    }
  };
  scan(pre.includedTokens, false); scan(pre.tokens, true);
  return { ...pre, diagnostics, globalInts, globalAliases, knownTypes, templateMap, primaryDefs, instantiations };
}
