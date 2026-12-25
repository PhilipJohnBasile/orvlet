// Exact rational arithmetic evaluator for the Calculate tool. Recursive descent; no eval/Function.

export class CalculateError extends Error {}

interface Rat { n: bigint; d: bigint } // d > 0, reduced

const MAX_DIGITS = 4000;
const MAX_EXPONENT = 10_000n;

function abs(a: bigint): bigint { return a < 0n ? -a : a; }
function gcd(a: bigint, b: bigint): bigint {
  a = abs(a); b = abs(b);
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}
function mk(n: bigint, d: bigint): Rat {
  if (d === 0n) throw new CalculateError("division by zero");
  if (d < 0n) { n = -n; d = -d; }
  const g = gcd(n, d) || 1n;
  const r = { n: n / g, d: d / g };
  if (r.n.toString().length > MAX_DIGITS || r.d.toString().length > MAX_DIGITS) {
    throw new CalculateError("result too large");
  }
  return r;
}
const add = (a: Rat, b: Rat) => mk(a.n * b.d + b.n * a.d, a.d * b.d);
const sub = (a: Rat, b: Rat) => mk(a.n * b.d - b.n * a.d, a.d * b.d);
const mul = (a: Rat, b: Rat) => mk(a.n * b.n, a.d * b.d);
const div = (a: Rat, b: Rat) => mk(a.n * b.d, a.d * b.n);
function mod(a: Rat, b: Rat): Rat {
  if (b.n === 0n) throw new CalculateError("modulo by zero");
  const q = (a.n * b.d) / (a.d * b.n); // truncated toward zero
  return sub(a, mul(b, mk(q, 1n)));
}
function pow(a: Rat, b: Rat): Rat {
  if (b.d !== 1n) throw new CalculateError("exponent must be a whole number");
  const e = b.n;
  if (abs(e) > MAX_EXPONENT) throw new CalculateError("exponent too large");
  if (e === 0n) return mk(1n, 1n);
  if (a.n === 0n && e < 0n) throw new CalculateError("division by zero");
  const k = abs(e);
  if (a.n.toString().length * Number(k) > MAX_DIGITS * 2 && abs(a.n) > 1n) {
    throw new CalculateError("result too large");
  }
  const p = mk(a.n ** k, a.d ** k);
  return e < 0n ? mk(p.d, p.n) : p;
}

type Token = { t: "num"; v: Rat } | { t: "op"; v: string };

function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (/[0-9.]/.test(c)) {
      const m = /^(\d+(?:\.\d*)?|\.\d+)(?:[eE]([+-]?\d+))?/.exec(src.slice(i));
      if (!m) throw new CalculateError(`invalid number at position ${i + 1}`);
      const [whole, frac = ""] = m[1]!.split(".");
      let n = BigInt((whole || "0") + frac);
      let d = 10n ** BigInt(frac.length);
      if (m[2] !== undefined) {
        const ex = BigInt(m[2]);
        if (abs(ex) > MAX_EXPONENT) throw new CalculateError("exponent too large");
        if (ex >= 0n) n *= 10n ** ex; else d *= 10n ** -ex;
      }
      out.push({ t: "num", v: mk(n, d) });
      i += m[0].length;
      continue;
    }
    if ("+-*/%^()".includes(c)) { out.push({ t: "op", v: c }); i++; continue; }
    if (c === "×") { out.push({ t: "op", v: "*" }); i++; continue; }
    if (c === "÷") { out.push({ t: "op", v: "/" }); i++; continue; }
    throw new CalculateError(`unsupported character "${c}" at position ${i + 1}; only numbers, + - * / % ^ and parentheses are allowed`);
  }
  return out;
}

export function evaluateExact(src: string): Rat {
  const toks = tokenize(src);
  let pos = 0;
  const peek = () => toks[pos];
  const isOp = (v: string) => { const t = peek(); return t?.t === "op" && t.v === v; };

  // expr := term (('+'|'-') term)*
  function expr(): Rat {
    let l = term();
    for (;;) {
      if (isOp("+")) { pos++; l = add(l, term()); }
      else if (isOp("-")) { pos++; l = sub(l, term()); }
      else return l;
    }
  }
  function term(): Rat {
    let l = unary();
    for (;;) {
      if (isOp("*")) { pos++; l = mul(l, unary()); }
      else if (isOp("/")) { pos++; l = div(l, unary()); }
      else if (isOp("%")) { pos++; l = mod(l, unary()); }
      else return l;
    }
  }
  // unary := ('-'|'+') unary | power ; so -2^2 = -4
  function unary(): Rat {
    if (isOp("-")) { pos++; const v = unary(); return mk(-v.n, v.d); }
    if (isOp("+")) { pos++; return unary(); }
    return power();
  }
  // power := atom ('^' unary)?  (right associative; exponent may be signed)
  function power(): Rat {
    const base = atom();
    if (isOp("^")) { pos++; return pow(base, unary()); }
    return base;
  }
  function atom(): Rat {
    const t = peek();
    if (!t) throw new CalculateError("unexpected end of expression");
    if (t.t === "num") { pos++; return t.v; }
    if (t.v === "(") {
      pos++;
      const v = expr();
      if (!isOp(")")) throw new CalculateError("missing closing parenthesis");
      pos++;
      return v;
    }
    throw new CalculateError(`unexpected "${t.v}"`);
  }

  const v = expr();
  if (pos < toks.length) {
    const t = toks[pos]!;
    throw new CalculateError(`unexpected "${t.t === "op" ? t.v : "number"}"`);
  }
  return v;
}

/** Decimal text of n/d to `places` digits (truncated), and whether it terminated. */
function decimalOf(r: Rat, places: number): { text: string; terminates: boolean } {
  const neg = r.n < 0n;
  const n = abs(r.n);
  const whole = n / r.d;
  let rem = n % r.d;
  let frac = "";
  while (rem !== 0n && frac.length < places) {
    rem *= 10n;
    frac += (rem / r.d).toString();
    rem %= r.d;
  }
  const text = `${neg && (whole !== 0n || frac !== "") ? "-" : ""}${whole}${frac ? "." + frac : ""}`;
  return { text, terminates: rem === 0n };
}

export function formatExact(r: Rat): { result: string; fraction?: string; approximation?: string } {
  if (r.d === 1n) return { result: r.n.toString() };
  const fraction = `${r.n}/${r.d}`;
  // Terminates iff the denominator has only factors 2 and 5.
  let d = r.d;
  let twos = 0, fives = 0;
  while (d % 2n === 0n) { d /= 2n; twos++; }
  while (d % 5n === 0n) { d /= 5n; fives++; }
  if (d === 1n) {
    return { result: decimalOf(r, Math.max(twos, fives)).text, fraction };
  }
  return { result: fraction, fraction, approximation: decimalOf(r, 20).text };
}
