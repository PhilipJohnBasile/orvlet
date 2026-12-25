// A bounded JMESPath subset for the A2UI MCP catalog (specs/a2ui-surfaces.md, "MCP catalog"). Written
// from the public JMESPath grammar (https://jmespath.org/specification.html); no library, no `eval`.
// Pure and total: a bad or unsupported expression returns an error string, never throws.
type Json = unknown;
type Node = { t: string; [key: string]: any };

export const JMESPATH_MAX_EXPRESSION_CHARS = 300;
const MAX_NODES = 200;
const BP: Record<string, number> = { eof: 0, id: 0, qid: 0, lit: 0, num: 0, rb: 0, rp: 0, comma: 0, rc: 0, cur: 0, pipe: 1, or: 2, and: 3, eq: 5, ne: 5, lt: 5, lte: 5, gt: 5, gte: 5, flatten: 9, star: 20, filter: 21, dot: 40, not: 45, lc: 50, lb: 55, lp: 60, colon: 0 };
interface Token { t: string; v?: Json }

function tokenize(source: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  const two = (a: string, t: string) => (source.startsWith(a, i) ? ((i += a.length), out.push({ t }), true) : false);
  while (i < source.length) {
    const c = source[i]!;
    if (/\s/u.test(c)) { i++; continue; }
    if (two("[]", "flatten") || two("[?", "filter") || two("||", "or") || two("&&", "and") || two("==", "eq") || two("!=", "ne") || two("<=", "lte") || two(">=", "gte")) continue;
    const single: Record<string, string> = { ".": "dot", "*": "star", "[": "lb", "]": "rb", "{": "lc", "}": "rc", "(": "lp", ")": "rp", ",": "comma", ":": "colon", "|": "pipe", "<": "lt", ">": "gt", "!": "not", "@": "cur" };
    if (single[c]) { out.push({ t: single[c]! }); i++; continue; }
    if (c === "'" || c === "\"" || c === "`") {
      let j = i + 1;
      let text = "";
      while (j < source.length && source[j] !== c) {
        if (source[j] === "\\" && j + 1 < source.length) { text += c === "\"" ? source.slice(j, j + 2) : source[j + 1] === c ? c : source.slice(j, j + 2); j += 2; continue; }
        text += source[j++];
      }
      if (j >= source.length) throw new Error(`unterminated ${c} at ${i}`);
      i = j + 1;
      if (c === "'") out.push({ t: "lit", v: text.replace(/\\\\/gu, "\\") });
      else if (c === "\"") out.push({ t: "qid", v: JSON.parse(`"${text}"`) });
      else out.push({ t: "lit", v: JSON.parse(text) });
      continue;
    }
    const number = /^-?\d+/u.exec(source.slice(i));
    if (number) { out.push({ t: "num", v: Number(number[0]) }); i += number[0].length; continue; }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/u.exec(source.slice(i));
    if (id) { out.push({ t: "id", v: id[0] }); i += id[0].length; continue; }
    throw new Error(`unsupported character ${JSON.stringify(c)} at ${i}`);
  }
  out.push({ t: "eof" });
  return out;
}

class Parser {
  private pos = 0;
  private nodes = 0;
  constructor(private readonly tokens: Token[]) {}
  private get cur() { return this.tokens[this.pos]!; }
  private look(n = 1) { return this.tokens[this.pos + n]?.t ?? "eof"; }
  private take(expected?: string): Token {
    const token = this.cur;
    if (expected && token.t !== expected) throw new Error(`expected ${expected} but found ${token.t}`);
    this.pos++;
    return token;
  }
  private mk(node: Node): Node {
    if (++this.nodes > MAX_NODES) throw new Error("expression is too large");
    return node;
  }
  parse(): Node {
    const node = this.expr(0);
    this.take("eof");
    return node;
  }
  expr(rbp: number): Node {
    let left = this.nud(this.take());
    while (rbp < (BP[this.cur.t] ?? 0)) left = this.led(this.take(), left);
    return left;
  }
  private nud(token: Token): Node {
    switch (token.t) {
      case "lit": return this.mk({ t: "lit", v: token.v });
      case "id":
        if (this.cur.t === "lp") return this.call(String(token.v));
        return this.mk({ t: "field", name: token.v });
      case "qid": return this.mk({ t: "field", name: token.v });
      case "cur": return this.mk({ t: "id" });
      case "star": return this.mk({ t: "vproj", left: this.mk({ t: "id" }), right: this.projRhs(BP.star!) });
      case "filter": return this.filter(this.mk({ t: "id" }));
      case "flatten": return this.mk({ t: "proj", left: this.mk({ t: "flatten", left: this.mk({ t: "id" }) }), right: this.projRhs(BP.flatten!) });
      case "lc": return this.hash();
      case "not": return this.mk({ t: "not", e: this.expr(BP.not!) });
      case "lp": { const e = this.expr(0); this.take("rp"); return e; }
      case "lb":
        if (this.cur.t === "num" || this.cur.t === "colon") return this.index(this.mk({ t: "id" }));
        if (this.cur.t === "star" && this.look() === "rb") { this.take(); this.take(); return this.mk({ t: "proj", left: this.mk({ t: "id" }), right: this.projRhs(BP.star!) }); }
        return this.list();
      default: throw new Error(`unexpected ${token.t}`);
    }
  }
  private led(token: Token, left: Node): Node {
    switch (token.t) {
      case "dot":
        if (this.cur.t === "star") { this.take(); return this.mk({ t: "vproj", left, right: this.projRhs(BP.star!) }); }
        return this.mk({ t: "sub", left, right: this.dotRhs(BP.dot!) });
      case "pipe": return this.mk({ t: "pipe", left, right: this.expr(BP.pipe!) });
      case "or": return this.mk({ t: "or", left, right: this.expr(BP.or!) });
      case "and": return this.mk({ t: "and", left, right: this.expr(BP.and!) });
      case "eq": case "ne": case "lt": case "lte": case "gt": case "gte":
        return this.mk({ t: "cmp", op: token.t, left, right: this.expr(BP[token.t]!) });
      case "flatten": return this.mk({ t: "proj", left: this.mk({ t: "flatten", left }), right: this.projRhs(BP.flatten!) });
      case "filter": return this.filter(left);
      case "lb":
        if (this.cur.t === "num" || this.cur.t === "colon") return this.index(left);
        this.take("star"); this.take("rb");
        return this.mk({ t: "proj", left, right: this.projRhs(BP.star!) });
      default: throw new Error(`unexpected ${token.t}`);
    }
  }
  private filter(left: Node): Node {
    const cond = this.expr(0);
    this.take("rb");
    return this.mk({ t: "fproj", left, cond, right: this.projRhs(BP.filter!) });
  }
  private index(left: Node): Node {
    const parts: Array<number | null> = [null];
    let colons = 0;
    while (this.cur.t !== "rb") {
      if (this.cur.t === "colon") { colons++; parts.push(null); this.take(); } else parts[parts.length - 1] = Number(this.take("num").v);
      if (colons > 2) throw new Error("bad slice");
    }
    this.take("rb");
    if (colons === 0) return this.mk({ t: "index", left, i: parts[0] });
    return this.mk({ t: "proj", left: this.mk({ t: "slice", left, a: parts[0] ?? null, b: parts[1] ?? null, s: parts[2] ?? null }), right: this.projRhs(BP.star!) });
  }
  private projRhs(bp: number): Node {
    const t = this.cur.t;
    if ((BP[t] ?? 0) < 10) return this.mk({ t: "id" });
    if (t === "lb" || t === "filter") return this.expr(bp);
    if (t === "dot") { this.take(); return this.dotRhs(bp); }
    throw new Error(`unexpected ${t}`);
  }
  private dotRhs(rbp: number): Node {
    const t = this.cur.t;
    if (t === "id" || t === "qid" || t === "star") return this.expr(rbp);
    this.take();
    if (t === "lb") return this.list();
    if (t === "lc") return this.hash();
    throw new Error(`unexpected ${t} after .`);
  }
  private list(): Node {
    const items = [this.expr(0)];
    while (this.cur.t === "comma") { this.take(); items.push(this.expr(0)); }
    this.take("rb");
    return this.mk({ t: "mlist", items });
  }
  private hash(): Node {
    const pairs: Array<[string, Node]> = [];
    do {
      if (pairs.length) this.take("comma");
      const key = this.take();
      if (key.t !== "id" && key.t !== "qid") throw new Error("hash key must be a name");
      this.take("colon");
      pairs.push([String(key.v), this.expr(0)]);
    } while (this.cur.t === "comma");
    this.take("rc");
    return this.mk({ t: "mhash", pairs });
  }
  private call(name: string): Node {
    this.take("lp");
    const args: Node[] = [];
    while (this.cur.t !== "rp") { if (args.length) this.take("comma"); args.push(this.expr(0)); }
    this.take("rp");
    return this.mk({ t: "call", name, args });
  }
}

const isObj = (v: Json): v is Record<string, Json> => typeof v === "object" && v !== null && !Array.isArray(v);
const truthy = (v: Json) => !(v === null || v === undefined || v === false || v === "" || (Array.isArray(v) && v.length === 0) || (isObj(v) && Object.keys(v).length === 0));
const same = (a: Json, b: Json): boolean => JSON.stringify(a) === JSON.stringify(b);
const SAFE_KEY = (k: string) => k !== "__proto__" && k !== "constructor" && k !== "prototype";

function slice(list: Json, a: number | null, b: number | null, s: number | null): Json {
  if (!Array.isArray(list)) return null;
  const step = s ?? 1;
  if (step === 0) throw new Error("slice step cannot be 0");
  const n = list.length;
  const clamp = (v: number | null, dflt: number, lo: number, hi: number) => (v === null ? dflt : Math.min(hi, Math.max(lo, v < 0 ? v + n : v)));
  const out: Json[] = [];
  if (step > 0) for (let i = clamp(a, 0, 0, n); i < clamp(b, n, 0, n); i += step) out.push(list[i]);
  else for (let i = clamp(a, n - 1, -1, n - 1); i > clamp(b, -1, -1, n - 1); i += step) out.push(list[i]);
  return out;
}

function fn(name: string, a: Json[]): Json {
  const [x, y] = a;
  switch (name) {
    case "length": return typeof x === "string" ? [...x].length : Array.isArray(x) ? x.length : isObj(x) ? Object.keys(x).length : null;
    case "keys": return isObj(x) ? Object.keys(x) : null;
    case "values": return isObj(x) ? Object.values(x) : null;
    case "join": return typeof x === "string" && Array.isArray(y) && y.every((i) => typeof i === "string") ? y.join(x) : null;
    case "contains": return typeof x === "string" ? typeof y === "string" && x.includes(y) : Array.isArray(x) ? x.some((i) => same(i, y)) : null;
    case "starts_with": return typeof x === "string" && typeof y === "string" ? x.startsWith(y) : null;
    case "ends_with": return typeof x === "string" && typeof y === "string" ? x.endsWith(y) : null;
    case "to_string": return typeof x === "string" ? x : JSON.stringify(x) ?? null;
    case "to_number": return typeof x === "number" ? x : typeof x === "string" && x.trim() && Number.isFinite(Number(x)) ? Number(x) : null;
    case "reverse": return Array.isArray(x) ? [...x].reverse() : typeof x === "string" ? [...x].reverse().join("") : null;
    case "sort": return Array.isArray(x) && (x.every((i) => typeof i === "number") || x.every((i) => typeof i === "string")) ? [...x].sort((p, q) => (p < q ? -1 : p > q ? 1 : 0)) : null;
    case "min": case "max": return Array.isArray(x) && x.length && (x.every((i) => typeof i === "number") || x.every((i) => typeof i === "string")) ? x.reduce((p, q) => ((name === "min" ? q < p : q > p) ? q : p)) : null;
    case "sum": return Array.isArray(x) && x.every((i) => typeof i === "number") ? x.reduce((p: number, q: number) => p + q, 0) : null;
    case "not_null": return a.find((i) => i !== null && i !== undefined) ?? null;
    case "type": return x === null ? "null" : Array.isArray(x) ? "array" : typeof x;
    default: throw new Error(`unsupported function ${name}`);
  }
}

function run(n: Node, d: Json): Json {
  switch (n.t) {
    case "id": return d;
    case "lit": return n.v;
    case "field": return isObj(d) && SAFE_KEY(n.name) && Object.hasOwn(d, n.name) ? d[n.name] : null;
    case "sub": return run(n.right, run(n.left, d));
    case "pipe": return run(n.right, run(n.left, d));
    case "index": { const v = run(n.left, d); if (!Array.isArray(v)) return null; const at = n.i < 0 ? v.length + n.i : n.i; return v[at] ?? null; }
    case "slice": return slice(run(n.left, d), n.a, n.b, n.s);
    case "flatten": { const v = run(n.left, d); return Array.isArray(v) ? v.flatMap((i) => (Array.isArray(i) ? i : [i])) : null; }
    case "proj": { const v = run(n.left, d); return Array.isArray(v) ? v.map((i) => run(n.right, i)).filter((i) => i !== null) : null; }
    case "vproj": { const v = run(n.left, d); return isObj(v) ? Object.entries(v).filter(([k]) => SAFE_KEY(k)).map(([, i]) => run(n.right, i)).filter((i) => i !== null) : null; }
    case "fproj": { const v = run(n.left, d); return Array.isArray(v) ? v.filter((i) => truthy(run(n.cond, i))).map((i) => run(n.right, i)).filter((i) => i !== null) : null; }
    case "or": { const l = run(n.left, d); return truthy(l) ? l : run(n.right, d); }
    case "and": { const l = run(n.left, d); return truthy(l) ? run(n.right, d) : l; }
    case "not": return !truthy(run(n.e, d));
    case "cmp": {
      const l = run(n.left, d);
      const r = run(n.right, d);
      if (n.op === "eq") return same(l, r);
      if (n.op === "ne") return !same(l, r);
      if (typeof l !== "number" || typeof r !== "number") return null;
      return n.op === "lt" ? l < r : n.op === "lte" ? l <= r : n.op === "gt" ? l > r : l >= r;
    }
    case "mlist": return d === null ? null : n.items.map((i: Node) => run(i, d));
    case "mhash": return d === null ? null : Object.fromEntries(n.pairs.filter(([k]: [string, Node]) => SAFE_KEY(k)).map(([k, i]: [string, Node]) => [k, run(i, d)]));
    case "call": return fn(n.name, n.args.map((i: Node) => run(i, d)));
    default: throw new Error(`unsupported ${n.t}`);
  }
}

/** Evaluates `expression` against `data`; `error` is set (and `value` undefined) when it cannot be run. */
export function evaluateJmespath(expression: string, data: Json): { value: Json } | { error: string } {
  if (expression.length > JMESPATH_MAX_EXPRESSION_CHARS) return { error: `expression is longer than ${JMESPATH_MAX_EXPRESSION_CHARS} characters` };
  try {
    return { value: run(new Parser(tokenize(expression)).parse(), data) };
  } catch (error) {
    return { error: error instanceof Error ? error.message.slice(0, 200) : "invalid expression" };
  }
}
