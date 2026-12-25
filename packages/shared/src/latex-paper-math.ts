/**
 * Equation conversion for the LaTeX paper workspace (specs/latex-paper-workspace.md,
 * "Equation conversion"): LaTeX math to MathML and Unicode math to LaTeX. Pure.
 */

export interface MathConversion {
  mathml: string;
  /** Commands the converter does not know; each became an <merror>. */
  unknownCommands: string[];
}

const GREEK: Record<string, string> = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ϵ", varepsilon: "ε",
  zeta: "ζ", eta: "η", theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ",
  lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", varpi: "ϖ", rho: "ρ",
  varrho: "ϱ", sigma: "σ", varsigma: "ς", tau: "τ", upsilon: "υ", phi: "ϕ",
  varphi: "φ", chi: "χ", psi: "ψ", omega: "ω",
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π",
  Sigma: "Σ", Upsilon: "Υ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
};

const OPERATORS: Record<string, string> = {
  leq: "≤", le: "≤", geq: "≥", ge: "≥", neq: "≠", ne: "≠", approx: "≈",
  equiv: "≡", sim: "∼", simeq: "≃", propto: "∝", cdot: "⋅", times: "×",
  div: "÷", pm: "±", mp: "∓", ast: "∗", star: "⋆", circ: "∘",
  in: "∈", notin: "∉", subset: "⊂", subseteq: "⊆", supset: "⊃", supseteq: "⊇",
  cup: "∪", cap: "∩", setminus: "∖", wedge: "∧", vee: "∨", neg: "¬",
  to: "→", rightarrow: "→", leftarrow: "←", Rightarrow: "⇒", Leftarrow: "⇐",
  leftrightarrow: "↔", Leftrightarrow: "⇔", mapsto: "↦", implies: "⟹", iff: "⟺",
  forall: "∀", exists: "∃", partial: "∂", nabla: "∇", ll: "≪", gg: "≫",
  mid: "∣", parallel: "∥", perp: "⊥", ldots: "…", cdots: "⋯", dots: "…",
  vdots: "⋮", ddots: "⋱", langle: "⟨", rangle: "⟩", lvert: "|", rvert: "|",
  lfloor: "⌊", rfloor: "⌋", lceil: "⌈", rceil: "⌉", prime: "′",
};

const IDENTIFIERS: Record<string, string> = {
  infty: "∞", emptyset: "∅", varnothing: "∅", hbar: "ℏ", ell: "ℓ", Re: "ℜ",
  Im: "ℑ", aleph: "ℵ",
};

const LARGE_OPERATORS: Record<string, string> = {
  sum: "∑", prod: "∏", coprod: "∐", int: "∫", iint: "∬", iiint: "∭",
  oint: "∮", bigcup: "⋃", bigcap: "⋂", bigoplus: "⨁", bigotimes: "⨂",
};

const FUNCTIONS = new Set([
  "sin", "cos", "tan", "cot", "sec", "csc", "arcsin", "arccos", "arctan", "sinh", "cosh", "tanh",
  "log", "ln", "lg", "exp", "max", "min", "sup", "inf", "lim", "limsup", "liminf", "det", "dim",
  "ker", "deg", "gcd", "arg", "Pr", "mod",
]);
const LIMIT_FUNCTIONS = new Set(["lim", "limsup", "liminf", "max", "min", "sup", "inf", "Pr", "det", "gcd"]);

const ACCENTS: Record<string, string> = {
  hat: "^", widehat: "^", bar: "¯", overline: "¯", vec: "→", tilde: "~", widetilde: "~",
  dot: "˙", ddot: "¨",
};

const FONTS: Record<string, string> = {
  mathrm: "normal", mathbf: "bold", mathit: "italic", mathsf: "sans-serif", mathtt: "monospace",
  mathbb: "double-struck", mathcal: "script", mathfrak: "fraktur", boldsymbol: "bold-italic", operatorname: "normal",
};

const SPACES: Record<string, string> = { ",": "0.1667em", ":": "0.2222em", ";": "0.2778em", quad: "1em", qquad: "2em", "!": "-0.1667em", " ": "0.2778em" };

export const escapeXml = (value: string) =>
  value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");

type Token = { kind: "command"; name: string } | { kind: "char"; value: string } | { kind: "open" } | { kind: "close" };

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index] as string;
    if (char === "\\") {
      const word = /^[A-Za-z]+/u.exec(source.slice(index + 1));
      if (word) {
        tokens.push({ kind: "command", name: word[0] });
        index += word[0].length;
      } else if (index + 1 < source.length) {
        tokens.push({ kind: "command", name: source[index + 1] as string });
        index += 1;
      }
    } else if (char === "{") tokens.push({ kind: "open" });
    else if (char === "}") tokens.push({ kind: "close" });
    else if (char === "%") {
      while (index < source.length && source[index] !== "\n") index += 1;
    } else if (!/\s/u.test(char)) tokens.push({ kind: "char", value: char });
  }
  return tokens;
}

class MathParser {
  index = 0;
  readonly unknown: string[] = [];
  constructor(readonly tokens: Token[]) {}

  peek(): Token | undefined {
    return this.tokens[this.index];
  }

  /** Parses until a close brace, `\right`, `&`, `\\` or the end; returns MathML siblings. */
  parseSequence(stopAtRow = false): string[] {
    const items: string[] = [];
    for (;;) {
      const token = this.peek();
      if (!token || token.kind === "close") break;
      if (token.kind === "command" && (token.name === "right" || token.name === "end")) break;
      if (stopAtRow && ((token.kind === "char" && token.value === "&") || (token.kind === "command" && token.name === "\\"))) break;
      const atom = this.parseAtom();
      if (atom === undefined) continue;
      items.push(this.parseScripts(atom.xml, atom.limits));
    }
    return items;
  }

  parseScripts(base: string, limits: boolean): string {
    let sub: string | undefined;
    let sup: string | undefined;
    for (;;) {
      const token = this.peek();
      if (token?.kind === "char" && (token.value === "_" || token.value === "^")) {
        this.index += 1;
        const argument = this.parseArgument();
        if (token.value === "_") sub = argument;
        else sup = argument;
        continue;
      }
      if (token?.kind === "char" && token.value === "'") {
        this.index += 1;
        sup = (sup ?? "") + "<mo>′</mo>";
        continue;
      }
      break;
    }
    if (sub !== undefined && sup !== undefined) return limits ? `<munderover>${base}${row(sub)}${row(sup)}</munderover>` : `<msubsup>${base}${row(sub)}${row(sup)}</msubsup>`;
    if (sub !== undefined) return limits ? `<munder>${base}${row(sub)}</munder>` : `<msub>${base}${row(sub)}</msub>`;
    if (sup !== undefined) return limits ? `<mover>${base}${row(sup)}</mover>` : `<msup>${base}${row(sup)}</msup>`;
    return base;
  }

  /** One argument: a braced group or a single atom. */
  parseArgument(): string {
    const token = this.peek();
    if (token?.kind === "open") {
      this.index += 1;
      const items = this.parseSequence();
      if (this.peek()?.kind === "close") this.index += 1;
      return items.join("");
    }
    const atom = this.parseAtom();
    return atom?.xml ?? "";
  }

  /** Raw text of a braced group (for \text and \begin names). */
  readRawGroup(): string {
    if (this.peek()?.kind !== "open") return "";
    this.index += 1;
    let depth = 1;
    let text = "";
    while (this.index < this.tokens.length) {
      const token = this.tokens[this.index] as Token;
      this.index += 1;
      if (token.kind === "open") depth += 1;
      if (token.kind === "close") {
        depth -= 1;
        if (depth === 0) break;
      }
      text += token.kind === "char" ? token.value : token.kind === "command" ? (token.name.length === 1 ? token.name : `\\${token.name} `) : token.kind === "open" ? "{" : "}";
    }
    return text;
  }

  readOptional(): string | undefined {
    const token = this.peek();
    if (!(token?.kind === "char" && token.value === "[")) return undefined;
    this.index += 1;
    const items: string[] = [];
    while (this.peek() && !(this.peek()?.kind === "char" && (this.peek() as { value: string }).value === "]")) {
      const atom = this.parseAtom();
      if (atom) items.push(this.parseScripts(atom.xml, false));
    }
    this.index += 1;
    return items.join("");
  }

  delimiter(): string {
    const token = this.peek();
    this.index += 1;
    if (!token) return "";
    if (token.kind === "char") return token.value === "." ? "" : `<mo fence="true">${escapeXml(token.value)}</mo>`;
    if (token.kind === "command") {
      const value = token.name === "{" ? "{" : token.name === "}" ? "}" : token.name === "|" ? "‖" : (OPERATORS[token.name] ?? token.name);
      return `<mo fence="true">${escapeXml(value)}</mo>`;
    }
    return "";
  }

  parseTable(): string {
    const rows: string[][] = [[]];
    let cell: string[] = [];
    for (;;) {
      cell.push(...this.parseSequence(true));
      const token = this.peek();
      if (token?.kind === "char" && token.value === "&") {
        this.index += 1;
        (rows[rows.length - 1] as string[]).push(cell.join(""));
        cell = [];
        continue;
      }
      if (token?.kind === "command" && token.name === "\\") {
        this.index += 1;
        (rows[rows.length - 1] as string[]).push(cell.join(""));
        cell = [];
        rows.push([]);
        continue;
      }
      break;
    }
    (rows[rows.length - 1] as string[]).push(cell.join(""));
    const filled = rows.filter((cells) => cells.some((value) => value.length > 0));
    return `<mtable>${filled.map((cells) => `<mtr>${cells.map((value) => `<mtd>${row(value)}</mtd>`).join("")}</mtr>`).join("")}</mtable>`;
  }

  parseAtom(): { xml: string; limits: boolean } | undefined {
    const token = this.peek();
    if (!token) return undefined;
    this.index += 1;
    if (token.kind === "open") {
      const items = this.parseSequence();
      if (this.peek()?.kind === "close") this.index += 1;
      return { xml: row(items.join("")), limits: false };
    }
    if (token.kind === "close") return undefined;
    if (token.kind === "char") {
      const value = token.value;
      if (/\d/u.test(value)) {
        let number = value;
        while (this.peek()?.kind === "char" && /[\d.]/u.test((this.peek() as { value: string }).value)) {
          number += (this.peek() as { value: string }).value;
          this.index += 1;
        }
        return { xml: `<mn>${number}</mn>`, limits: false };
      }
      if (/\p{L}/u.test(value)) return { xml: `<mi>${escapeXml(value)}</mi>`, limits: false };
      if (value === "~") return { xml: `<mspace width="0.2778em"/>`, limits: false };
      if (value === "&" || value === "_" || value === "^") return undefined;
      return { xml: `<mo>${escapeXml(value === "-" ? "−" : value)}</mo>`, limits: false };
    }
    const name = token.name;
    if (GREEK[name]) return { xml: `<mi>${GREEK[name]}</mi>`, limits: false };
    if (IDENTIFIERS[name]) return { xml: `<mi>${IDENTIFIERS[name]}</mi>`, limits: false };
    if (OPERATORS[name]) return { xml: `<mo>${OPERATORS[name]}</mo>`, limits: false };
    if (LARGE_OPERATORS[name]) {
      const integral = name.includes("int");
      return { xml: `<mo largeop="true"${integral ? "" : ' movablelimits="true"'}>${LARGE_OPERATORS[name]}</mo>`, limits: !integral };
    }
    if (FUNCTIONS.has(name)) return { xml: `<mi mathvariant="normal">${name}</mi>`, limits: LIMIT_FUNCTIONS.has(name) };
    if (SPACES[name]) return { xml: `<mspace width="${SPACES[name]}"/>`, limits: false };
    if (name === "{" || name === "}" || name === "%" || name === "$" || name === "#" || name === "&" || name === "_") return { xml: `<mo>${escapeXml(name)}</mo>`, limits: false };
    if (name === "|") return { xml: "<mo>‖</mo>", limits: false };
    if (name === "\\") return undefined;
    if (name === "frac" || name === "dfrac" || name === "tfrac" || name === "binom") {
      const numerator = this.parseArgument();
      const denominator = this.parseArgument();
      if (name === "binom") return { xml: `<mrow><mo>(</mo><mfrac linethickness="0">${row(numerator)}${row(denominator)}</mfrac><mo>)</mo></mrow>`, limits: false };
      return { xml: `<mfrac>${row(numerator)}${row(denominator)}</mfrac>`, limits: false };
    }
    if (name === "sqrt") {
      const index = this.readOptional();
      const radicand = this.parseArgument();
      return { xml: index ? `<mroot>${row(radicand)}${row(index)}</mroot>` : `<msqrt>${radicand}</msqrt>`, limits: false };
    }
    if (ACCENTS[name]) {
      const base = this.parseArgument();
      return { xml: `<mover accent="true">${row(base)}<mo>${ACCENTS[name]}</mo></mover>`, limits: false };
    }
    if (name === "underline") return { xml: `<munder>${row(this.parseArgument())}<mo>_</mo></munder>`, limits: false };
    if (FONTS[name]) {
      const raw = this.peek()?.kind === "open" ? undefined : this.parseArgument();
      if (raw !== undefined) return { xml: `<mstyle mathvariant="${FONTS[name]}">${raw}</mstyle>`, limits: false };
      const save = this.index;
      const text = this.readRawGroup();
      if (/^[A-Za-z0-9 ]*$/u.test(text)) {
        const tag = /^\d+$/u.test(text) ? "mn" : "mi";
        return { xml: `<${tag} mathvariant="${FONTS[name]}">${escapeXml(text)}</${tag}>`, limits: false };
      }
      this.index = save;
      return { xml: `<mstyle mathvariant="${FONTS[name]}">${this.parseArgument()}</mstyle>`, limits: false };
    }
    if (name === "text" || name === "textrm" || name === "mbox" || name === "textit" || name === "textbf") {
      return { xml: `<mtext>${escapeXml(this.readRawGroup())}</mtext>`, limits: false };
    }
    if (name === "left") {
      const open = this.delimiter();
      const inner = this.parseSequence();
      let close = "";
      if (this.peek()?.kind === "command" && (this.peek() as { name: string }).name === "right") {
        this.index += 1;
        close = this.delimiter();
      }
      return { xml: `<mrow>${open}${inner.join("")}${close}</mrow>`, limits: false };
    }
    if (name === "big" || name === "Big" || name === "bigg" || name === "Bigg" || name === "bigl" || name === "bigr" || name === "Bigl" || name === "Bigr") {
      return { xml: this.delimiter(), limits: false };
    }
    if (name === "begin") {
      const environment = this.readRawGroup().trim();
      if (/^(?:array|tabular)$/u.test(environment)) this.readRawGroup();
      const table = this.parseTable();
      if (this.peek()?.kind === "command" && (this.peek() as { name: string }).name === "end") {
        this.index += 1;
        this.readRawGroup();
      }
      const fences: Record<string, [string, string]> = { pmatrix: ["(", ")"], bmatrix: ["[", "]"], Bmatrix: ["{", "}"], vmatrix: ["|", "|"], Vmatrix: ["‖", "‖"], cases: ["{", ""] };
      const fence = fences[environment];
      return { xml: fence ? `<mrow><mo>${escapeXml(fence[0])}</mo>${table}${fence[1] ? `<mo>${escapeXml(fence[1])}</mo>` : ""}</mrow>` : table, limits: false };
    }
    if (name === "label" || name === "nonumber" || name === "notag" || name === "displaystyle" || name === "textstyle" || name === "limits" || name === "nolimits") {
      if (name === "label") this.readRawGroup();
      return undefined;
    }
    this.unknown.push(name);
    return { xml: `<merror><mtext>\\${escapeXml(name)}</mtext></merror>`, limits: false };
  }
}

const row = (content: string) => (/^<(mi|mn|mo|mrow|mtext)[ >]/u.test(content) && countTopLevel(content) === 1 ? content : `<mrow>${content}</mrow>`);

function countTopLevel(xml: string): number {
  let depth = 0;
  let count = 0;
  for (const match of xml.matchAll(/<(\/?)([a-z]+)[^>]*?(\/?)>/gu)) {
    if (match[1] === "/") depth -= 1;
    else if (match[3] === "/") {
      if (depth === 0) count += 1;
    } else {
      if (depth === 0) count += 1;
      depth += 1;
    }
  }
  return count;
}

/** Converts LaTeX math (without `$` delimiters) to a `<math>` element. */
export function latexToMathml(source: string, options: { display?: boolean } = {}): MathConversion {
  const parser = new MathParser(tokenize(source));
  let content = "";
  // A top-level `&` or `\\` (align bodies) becomes a table.
  const hasRows = /(^|[^\\])&|\\\\/u.test(source);
  if (hasRows) content = parser.parseTable();
  else content = parser.parseSequence().join("");
  while (parser.index < parser.tokens.length) {
    // Stray closing braces or \right/\end at top level: skip them, keep converting.
    parser.index += 1;
    content += hasRows ? "" : parser.parseSequence().join("");
  }
  const display = options.display ? ' display="block"' : "";
  const annotation = `<annotation encoding="application/x-tex">${escapeXml(source.trim())}</annotation>`;
  return {
    mathml: `<math xmlns="http://www.w3.org/1998/Math/MathML"${display}><semantics><mrow>${content}</mrow>${annotation}</semantics></math>`,
    unknownCommands: [...new Set(parser.unknown)],
  };
}

const UNICODE_TO_LATEX: Record<string, string> = Object.fromEntries([
  ...Object.entries(GREEK).filter(([name]) => !name.startsWith("var") || name === "varepsilon").map(([name, char]) => [char, `\\${name}`]),
  ["ε", "\\epsilon"], ["φ", "\\phi"],
  ["≤", "\\leq"], ["≥", "\\geq"], ["≠", "\\neq"], ["≈", "\\approx"], ["≡", "\\equiv"],
  ["×", "\\times"], ["·", "\\cdot"], ["⋅", "\\cdot"], ["÷", "\\div"], ["±", "\\pm"],
  ["∞", "\\infty"], ["∂", "\\partial"], ["∇", "\\nabla"], ["∈", "\\in"], ["∉", "\\notin"],
  ["∑", "\\sum"], ["∏", "\\prod"], ["∫", "\\int"], ["→", "\\to"], ["⇒", "\\Rightarrow"],
  ["⇔", "\\Leftrightarrow"], ["∀", "\\forall"], ["∃", "\\exists"], ["∩", "\\cap"], ["∪", "\\cup"],
  ["⊂", "\\subset"], ["⊆", "\\subseteq"], ["∅", "\\emptyset"], ["−", "-"], ["′", "'"],
]);
const SUPERSCRIPTS: Record<string, string> = { "⁰": "0", "¹": "1", "²": "2", "³": "3", "⁴": "4", "⁵": "5", "⁶": "6", "⁷": "7", "⁸": "8", "⁹": "9", "⁺": "+", "⁻": "-", "ⁿ": "n", "ⁱ": "i" };
const SUBSCRIPTS: Record<string, string> = { "₀": "0", "₁": "1", "₂": "2", "₃": "3", "₄": "4", "₅": "5", "₆": "6", "₇": "7", "₈": "8", "₉": "9", "₊": "+", "₋": "-", "ᵢ": "i", "ⱼ": "j", "ₙ": "n" };

/** Converts Unicode math text (for example pasted from a PDF) to LaTeX. */
export function unicodeMathToLatex(source: string): string {
  let out = "";
  const chars = [...source];
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index] as string;
    if (SUPERSCRIPTS[char] || SUBSCRIPTS[char]) {
      const table = SUPERSCRIPTS[char] ? SUPERSCRIPTS : SUBSCRIPTS;
      let run = "";
      while (index < chars.length && table[chars[index] as string]) {
        run += table[chars[index] as string];
        index += 1;
      }
      index -= 1;
      out += `${table === SUPERSCRIPTS ? "^" : "_"}${run.length === 1 ? run : `{${run}}`}`;
      continue;
    }
    if (char === "√") {
      const rest = chars.slice(index + 1).join("");
      if (rest.startsWith("(")) {
        let depth = 0;
        let end = 0;
        for (; end < rest.length; end += 1) {
          if (rest[end] === "(") depth += 1;
          else if (rest[end] === ")") {
            depth -= 1;
            if (depth === 0) break;
          }
        }
        out += `\\sqrt{${unicodeMathToLatex(rest.slice(1, end))}}`;
        index += Array.from(rest.slice(0, end + 1)).length;
        continue;
      }
      const operand = /^[\p{L}\p{N}]+/u.exec(rest)?.[0] ?? "";
      out += `\\sqrt{${unicodeMathToLatex(operand)}}`;
      index += [...operand].length;
      continue;
    }
    const mapped = UNICODE_TO_LATEX[char];
    if (mapped) {
      const next = chars[index + 1];
      out += mapped.startsWith("\\") && /[A-Za-z]$/u.test(mapped) && next !== undefined && /[A-Za-z]/u.test(next) ? `${mapped} ` : mapped;
      continue;
    }
    out += char;
  }
  return out;
}
