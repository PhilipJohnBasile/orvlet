// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// First-party zero-dependency TeX-to-MathML Core renderer for Electron 41 / Chromium 146 native MathML.
// Replaces katex & @streamdown/math (specs/native-dependency-diet-and-license-reduction.md).

const SYMBOLS: Readonly<Record<string, string>> = {
  alpha: "\u03B1", beta: "\u03B2", gamma: "\u03B3", delta: "\u03B4", epsilon: "\u03F5",
  varepsilon: "\u03B5", zeta: "\u03B6", eta: "\u03B7", theta: "\u03B8", vartheta: "\u03D1",
  iota: "\u03B9", kappa: "\u03BA", lambda: "\u03BB", mu: "\u03BC", nu: "\u03BD",
  xi: "\u03BE", pi: "\u03C0", rho: "\u03C1", sigma: "\u03C3", tau: "\u03C4",
  upsilon: "\u03C5", phi: "\u03D5", varphi: "\u03C6", chi: "\u03C7", psi: "\u03C8", omega: "\u03C9",
  Gamma: "\u0393", Delta: "\u0394", Theta: "\u0398", Lambda: "\u039B", Xi: "\u039E",
  Pi: "\u03A0", Sigma: "\u03A3", Phi: "\u03A6", Psi: "\u03A8", Omega: "\u03A9",
  infty: "\u221E", partial: "\u2202", nabla: "\u2207", pm: "\u00B1", mp: "\u2213",
  times: "\u00D7", div: "\u00F7", cdot: "\u22C5", dots: "\u2026", ldots: "\u2026", cdots: "\u22EF",
  le: "\u2264", leq: "\u2264", ge: "\u2265", geq: "\u2265", ne: "\u2260", neq: "\u2260",
  approx: "\u2248", equiv: "\u2261", sim: "\u223C", simeq: "\u2243", propto: "\u221D",
  to: "\u2192", rightarrow: "\u2192", leftarrow: "\u2190", Rightarrow: "\u21D2", Leftarrow: "\u21D0",
  leftrightarrow: "\u2194", Leftrightarrow: "\u21D4", mapsto: "\u21A6",
  in: "\u2208", notin: "\u2209", subset: "\u2282", subseteq: "\u2286", supset: "\u2283",
  cup: "\u222A", cap: "\u2229", emptyset: "\u2205", forall: "\u2200", exists: "\u2203",
  neg: "\u00AC", land: "\u2227", lor: "\u2228", sum: "\u2211", prod: "\u220F", int: "\u222B",
  oint: "\u222E", ell: "\u2113", hbar: "\u210F", Re: "\u211C", Im: "\u2111",
  langle: "\u27E8", rangle: "\u27E9", lfloor: "\u230A", rfloor: "\u230B", lceil: "\u2308", rceil: "\u2309",
  mid: "|", parallel: "\u2225", perp: "\u22A5", angle: "\u2220", circ: "\u2218", bullet: "\u2022",
  quad: "\u2001", qquad: "\u2001\u2001", ",": "\u2009", ";": "\u2004", "!": "", " ": "\u00A0",
  "%": "%", "$": "$", "&": "&", "#": "#", "_": "_", "{": "{", "}": "}", "\\": "\\",
};

const FUNCTIONS = new Set([
  "sin", "cos", "tan", "cot", "sec", "csc", "arcsin", "arccos", "arctan",
  "sinh", "cosh", "tanh", "log", "ln", "exp", "lim", "sup", "inf", "max", "min",
  "arg", "deg", "det", "dim", "gcd", "hom", "ker", "Pr", "mod",
]);

function escXml(s: string): string {
  return s.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");
}

class TexParser {
  private pos = 0;
  constructor(private readonly src: string) {}

  private skipWs(): void {
    while (this.pos < this.src.length && /\s/u.test(this.src[this.pos]!)) this.pos += 1;
  }

  private readGroup(): string {
    this.skipWs();
    if (this.pos >= this.src.length) return "";
    if (this.src[this.pos] === "{") {
      this.pos += 1;
      let depth = 1;
      const start = this.pos;
      while (this.pos < this.src.length && depth > 0) {
        const ch = this.src[this.pos]!;
        if (ch === "\\" && this.pos + 1 < this.src.length) { this.pos += 2; continue; }
        if (ch === "{") depth += 1;
        else if (ch === "}") depth -= 1;
        this.pos += 1;
      }
      if (depth !== 0) throw new Error("Unbalanced braces in TeX expression");
      return this.src.slice(start, this.pos - 1);
    }
    return this.readAtomRaw();
  }

  private readBracketOpt(): string | null {
    this.skipWs();
    if (this.src[this.pos] !== "[") return null;
    this.pos += 1;
    const start = this.pos;
    while (this.pos < this.src.length && this.src[this.pos] !== "]") this.pos += 1;
    if (this.src[this.pos] !== "]") throw new Error("Unbalanced bracket in TeX expression");
    const content = this.src.slice(start, this.pos);
    this.pos += 1;
    return content;
  }

  private readAtomRaw(): string {
    this.skipWs();
    if (this.pos >= this.src.length) return "";
    if (this.src[this.pos] === "\\") {
      const start = this.pos;
      this.pos += 1;
      if (this.pos < this.src.length && /[A-Za-z]/u.test(this.src[this.pos]!)) {
        while (this.pos < this.src.length && /[A-Za-z]/u.test(this.src[this.pos]!)) this.pos += 1;
      } else if (this.pos < this.src.length) {
        this.pos += 1;
      }
      return this.src.slice(start, this.pos);
    }
    return this.src[this.pos++]!;
  }

  private parsePrimary(): string {
    this.skipWs();
    if (this.pos >= this.src.length) return "";
    const ch = this.src[this.pos]!;

    if (ch === "{") {
      const inner = this.readGroup();
      return `<mrow>${new TexParser(inner).parseAll()}</mrow>`;
    }

    if (ch === "\\") {
      this.pos += 1;
      if (this.pos >= this.src.length) return "";
      let cmd = "";
      if (/[A-Za-z]/u.test(this.src[this.pos]!)) {
        while (this.pos < this.src.length && /[A-Za-z]/u.test(this.src[this.pos]!)) cmd += this.src[this.pos++];
      } else {
        cmd = this.src[this.pos++]!;
      }

      if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac") {
        const num = new TexParser(this.readGroup()).parseAll();
        const den = new TexParser(this.readGroup()).parseAll();
        return `<mfrac><mrow>${num}</mrow><mrow>${den}</mrow></mfrac>`;
      }
      if (cmd === "sqrt") {
        const idx = this.readBracketOpt();
        const body = new TexParser(this.readGroup()).parseAll();
        return idx ? `<mroot><mrow>${body}</mrow><mrow>${new TexParser(idx).parseAll()}</mrow></mroot>` : `<msqrt><mrow>${body}</mrow></msqrt>`;
      }
      if (cmd === "text" || cmd === "textrm" || cmd === "mathrm" || cmd === "operatorname") {
        return `<mtext>${escXml(this.readGroup())}</mtext>`;
      }
      if (cmd === "mathbf" || cmd === "boldsymbol" || cmd === "bm") {
        return `<mrow mathvariant="bold">${new TexParser(this.readGroup()).parseAll()}</mrow>`;
      }
      if (cmd === "mathbb" || cmd === "mathcal" || cmd === "mathit" || cmd === "mathsf" || cmd === "mathtt") {
        return `<mi>${escXml(this.readGroup())}</mi>`;
      }
      if (cmd === "overline" || cmd === "bar") {
        return `<mover><mrow>${new TexParser(this.readGroup()).parseAll()}</mrow><mo>&#xAF;</mo></mover>`;
      }
      if (cmd === "hat" || cmd === "widehat") {
        return `<mover><mrow>${new TexParser(this.readGroup()).parseAll()}</mrow><mo>^</mo></mover>`;
      }
      if (cmd === "vec") {
        return `<mover><mrow>${new TexParser(this.readGroup()).parseAll()}</mrow><mo>&#x2192;</mo></mover>`;
      }
      if (cmd === "left" || cmd === "right") {
        const delim = this.readAtomRaw().replace(/^\\/u, "");
        if (delim === ".") return "";
        const mapped = SYMBOLS[delim] ?? delim;
        return `<mo stretchy="true">${escXml(mapped)}</mo>`;
      }
      if (cmd === "begin") {
        const env = this.readGroup();
        const endToken = `\\end{${env}}`;
        const endIdx = this.src.indexOf(endToken, this.pos);
        if (endIdx < 0) throw new Error(`Missing ${endToken}`);
        const body = this.src.slice(this.pos, endIdx);
        this.pos = endIdx + endToken.length;
        const rows = body.split(/\\\\/u).map((row) => {
          const cells = row.split("&").map((c) => `<mtd><mrow>${new TexParser(c).parseAll()}</mrow></mtd>`).join("");
          return `<mtr>${cells}</mtr>`;
        });
        const table = `<mtable>${rows.join("")}</mtable>`;
        if (env === "pmatrix") return `<mrow><mo>(</mo>${table}<mo>)</mo></mrow>`;
        if (env === "bmatrix") return `<mrow><mo>[</mo>${table}<mo>]</mo></mrow>`;
        if (env === "Bmatrix" || env === "cases") return `<mrow><mo>{</mo>${table}${env === "cases" ? "" : "<mo>}</mo>"}</mrow>`;
        if (env === "vmatrix") return `<mrow><mo>|</mo>${table}<mo>|</mo></mrow>`;
        return table;
      }
      if (FUNCTIONS.has(cmd)) return `<mi mathvariant="normal">${escXml(cmd)}</mi>`;
      if (cmd in SYMBOLS) {
        const sym = SYMBOLS[cmd]!;
        return sym ? `<mo>${escXml(sym)}</mo>` : "";
      }
      return `<mi>${escXml(cmd)}</mi>`;
    }

    if (/[0-9]/u.test(ch)) {
      let num = "";
      while (this.pos < this.src.length && /[0-9.]/u.test(this.src[this.pos]!)) num += this.src[this.pos++];
      return `<mn>${escXml(num)}</mn>`;
    }
    if (/[A-Za-z]/u.test(ch)) {
      this.pos += 1;
      return `<mi>${escXml(ch)}</mi>`;
    }
    this.pos += 1;
    if (ch === "'" ) return "<mo>&#x2032;</mo>";
    return `<mo>${escXml(ch)}</mo>`;
  }

  parseAll(): string {
    const out: string[] = [];
    while (this.pos < this.src.length) {
      this.skipWs();
      if (this.pos >= this.src.length) break;
      let base = this.parsePrimary();
      if (!base) continue;
      let sub: string | null = null;
      let sup: string | null = null;
      for (let k = 0; k < 2; k += 1) {
        this.skipWs();
        if (this.src[this.pos] === "_" && sub === null) {
          this.pos += 1;
          sub = `<mrow>${new TexParser(this.readGroup()).parseAll()}</mrow>`;
        } else if (this.src[this.pos] === "^" && sup === null) {
          this.pos += 1;
          sup = `<mrow>${new TexParser(this.readGroup()).parseAll()}</mrow>`;
        } else {
          break;
        }
      }
      if (sub !== null && sup !== null) base = `<msubsup>${base}${sub}${sup}</msubsup>`;
      else if (sub !== null) base = `<msub>${base}${sub}</msub>`;
      else if (sup !== null) base = `<msup>${base}${sup}</msup>`;
      out.push(base);
    }
    return out.join("");
  }
}

export function renderTexToMathML(
  tex: string,
  options: { displayMode?: boolean; throwOnError?: boolean } = {},
): string {
  const trimmed = tex.trim();
  const display = options.displayMode ? "block" : "inline";
  try {
    // Reject unbalanced braces upfront when throwOnError is set.
    let depth = 0;
    for (let i = 0; i < trimmed.length; i += 1) {
      if (trimmed[i] === "\\") { i += 1; continue; }
      if (trimmed[i] === "{") depth += 1;
      else if (trimmed[i] === "}") {
        depth -= 1;
        if (depth < 0) throw new Error("Unbalanced closing brace");
      }
    }
    if (depth !== 0) throw new Error("Unbalanced opening brace");
    const body = new TexParser(trimmed).parseAll();
    const annotation = `<annotation encoding="application/x-tex">${escXml(trimmed)}</annotation>`;
    const inner = `<span class="katex"><span class="katex-mathml"><math xmlns="http://www.w3.org/1998/Math/MathML" display="${display}"><semantics><mrow>${body}</mrow>${annotation}</semantics></math></span></span>`;
    return options.displayMode ? `<span class="katex-display">${inner}</span>` : inner;
  } catch (err) {
    if (options.throwOnError) throw err;
    return `<span class="katex katex-error">${escXml(trimmed)}</span>`;
  }
}
