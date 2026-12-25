// Display math in the terminal transcript (specs/tui.md, "Diagrams, math and links"): a pure,
// best-effort conversion of common LaTeX to Unicode text. Anything it does not know stays as written.

const SYMBOLS: Record<string, string> = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε", zeta: "ζ", eta: "η",
  theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π",
  rho: "ρ", sigma: "σ", tau: "τ", upsilon: "υ", phi: "φ", varphi: "φ", chi: "χ", psi: "ψ", omega: "ω",
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π", Sigma: "Σ", Phi: "Φ", Psi: "Ψ",
  Omega: "Ω", times: "×", cdot: "·", div: "÷", pm: "±", mp: "∓", leq: "≤", le: "≤", geq: "≥", ge: "≥",
  neq: "≠", ne: "≠", approx: "≈", equiv: "≡", sim: "∼", propto: "∝", infty: "∞", sum: "∑", prod: "∏",
  int: "∫", oint: "∮", partial: "∂", nabla: "∇", to: "→", rightarrow: "→", leftarrow: "←",
  Rightarrow: "⇒", Leftarrow: "⇐", leftrightarrow: "↔", Leftrightarrow: "⇔", mapsto: "↦", in: "∈",
  notin: "∉", subset: "⊂", subseteq: "⊆", supset: "⊃", cup: "∪", cap: "∩", emptyset: "∅",
  forall: "∀", exists: "∃", neg: "¬", land: "∧", lor: "∨", ldots: "…", cdots: "⋯", dots: "…",
  circ: "∘", degree: "°", prime: "′", hbar: "ℏ", ell: "ℓ", Re: "ℜ", Im: "ℑ", aleph: "ℵ",
  langle: "⟨", rangle: "⟩", lceil: "⌈", rceil: "⌉", lfloor: "⌊", rfloor: "⌋", mid: "∣", star: "⋆",
  quad: "  ", qquad: "    ",
};

const SUPERSCRIPT: Record<string, string> = {
  "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹",
  "+": "⁺", "-": "⁻", "=": "⁼", "(": "⁽", ")": "⁾", n: "ⁿ", i: "ⁱ", T: "ᵀ", k: "ᵏ", x: "ˣ", "*": "*",
};
const SUBSCRIPT: Record<string, string> = {
  "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉",
  "+": "₊", "-": "₋", "=": "₌", "(": "₍", ")": "₎", a: "ₐ", e: "ₑ", i: "ᵢ", j: "ⱼ", k: "ₖ", n: "ₙ",
  o: "ₒ", x: "ₓ", t: "ₜ", m: "ₘ",
};

/** The text of a `{…}` group starting at `index` (which points at `{`), and the index after it. */
function readGroup(text: string, index: number): { body: string; end: number } | undefined {
  if (text[index] !== "{") return undefined;
  let depth = 0;
  for (let at = index; at < text.length; at += 1) {
    if (text[at] === "{") depth += 1;
    else if (text[at] === "}") {
      depth -= 1;
      if (depth === 0) return { body: text.slice(index + 1, at), end: at + 1 };
    }
  }
  return undefined;
}

/** The argument of `^`, `_`, `\sqrt` or `\frac`: a group, a command or one character. */
function readArgument(text: string, index: number): { body: string; end: number } {
  const group = readGroup(text, index);
  if (group) return group;
  if (text[index] === "\\") {
    const command = /^\\([A-Za-z]+)/u.exec(text.slice(index));
    if (command) return { body: command[0], end: index + command[0].length };
  }
  return { body: text[index] ?? "", end: Math.min(text.length, index + 1) };
}

function script(body: string, table: Record<string, string>, marker: string): string {
  const converted = latexToUnicode(body);
  const chars = [...converted];
  if (chars.length > 0 && chars.every((char) => table[char] !== undefined)) return chars.map((char) => table[char]).join("");
  return chars.length === 1 ? `${marker}${converted}` : `${marker}(${converted})`;
}

const needsParens = (value: string) => /[\s+\-−=/]/u.test(value) && !/^\(.*\)$/u.test(value);

const COMMANDS = new Set(["frac", "dfrac", "tfrac", "sqrt", "text", "mathrm", "mathbf", "mathit", "mathsf", "mathtt", "operatorname", "textbf", "mathbb", "mathcal", "sin", "cos", "tan", "log", "ln", "exp", "lim", "max", "min", "det", "left", "right", "displaystyle", "limits", "begin", "end"]);
const MATRIX_ENVIRONMENTS = new Set(["matrix", "pmatrix", "bmatrix", "Bmatrix", "vmatrix", "Vmatrix", "smallmatrix"]);
const COMMANDS_WITH_ARGUMENTS = new Set(["text", "mathrm", "mathbf", "mathit", "mathsf", "mathtt", "operatorname", "textbf", "mathbb", "mathcal"]);

export function terminalMathSupported(source: string): boolean {
  if (source.length > 8192) return false;
  let depth = 0;
  for (const char of source) {
    if (char === "{" && ++depth > 32) return false;
    if (char === "}" && --depth < 0) return false;
  }
  if (depth !== 0) return false;
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] !== "\\") continue;
    if (source[index + 1] === "\\" || !/[A-Za-z]/u.test(source[index + 1] ?? "")) {
      index += 1;
      continue;
    }
    let end = index + 2;
    while (/[A-Za-z]/u.test(source[end] ?? "")) end += 1;
    const command = source.slice(index + 1, end);
    if (!Object.hasOwn(SYMBOLS, command) && !COMMANDS.has(command)) return false;
    index = end - 1;
  }
  const environmentCommands = [...source.matchAll(/\\(?:begin|end)\b/gu)].length;
  const environments = [...source.matchAll(/\\(begin|end)\{([^{}]+)\}/gu)];
  if (environmentCommands !== environments.length) return false;
  const openEnvironments: string[] = [];
  for (const environment of environments) {
    const [, action, name] = environment;
    if (!MATRIX_ENVIRONMENTS.has(name!)) return false;
    if (action === "begin") openEnvironments.push(name!);
    else if (openEnvironments.pop() !== name) return false;
  }
  if (openEnvironments.length > 0) return false;
  return true;
}

/** Converts one LaTeX expression to readable Unicode text. */
export function latexToUnicode(source: string): string {
  if (!terminalMathSupported(source)) return source;
  let out = "";
  let index = 0;
  const text = source.replace(/\\left|\\right|\\displaystyle|\\limits/gu, "");
  while (index < text.length) {
    const char = text[index]!;
    if (char === "\\") {
      if (text[index + 1] === "\\") {
        out += "\n";
        index += 2;
        continue;
      }
      const spacing = /^\\[,;:! ]/u.exec(text.slice(index));
      if (spacing) {
        out += spacing[0] === "\\!" ? "" : " ";
        index += 2;
        continue;
      }
      const match = /^\\([A-Za-z]+)/u.exec(text.slice(index));
      if (!match) {
        out += text[index + 1] ?? "";
        index += 2;
        continue;
      }
      const name = match[1]!;
      index += match[0].length;
      if (name === "frac" || name === "dfrac" || name === "tfrac") {
        const numerator = readArgument(text, index);
        const denominator = readArgument(text, numerator.end);
        index = denominator.end;
        const top = latexToUnicode(numerator.body);
        const bottom = latexToUnicode(denominator.body);
        out += `${needsParens(top) ? `(${top})` : top}/${needsParens(bottom) ? `(${bottom})` : bottom}`;
        continue;
      }
      if (name === "sqrt") {
        const argument = readArgument(text, index);
        index = argument.end;
        const inner = latexToUnicode(argument.body);
        out += [...inner].length === 1 ? `√${inner}` : `√(${inner})`;
        continue;
      }
      if (["text", "mathrm", "mathbf", "mathit", "mathsf", "mathtt", "operatorname", "textbf", "mathbb", "mathcal"].includes(name)) {
        const argument = readArgument(text, index);
        index = argument.end;
        out += name.startsWith("text") ? argument.body : latexToUnicode(argument.body);
        continue;
      }
      out += SYMBOLS[name] ?? (["sin", "cos", "tan", "log", "ln", "exp", "lim", "max", "min", "det"].includes(name) ? name : `\\${name}`);
      continue;
    }
    if (char === "^" || char === "_") {
      const argument = readArgument(text, index + 1);
      index = argument.end;
      out += script(argument.body, char === "^" ? SUPERSCRIPT : SUBSCRIPT, char);
      continue;
    }
    if (char === "{" || char === "}") {
      index += 1;
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

type MathLayout = { lines: string[]; baseline: number };

const MAX_LAYOUT_WIDTH = 256;
const MAX_LAYOUT_LINES = 128;

function layoutWidth(layout: MathLayout): number {
  return Math.max(0, ...layout.lines.map((line) => [...line].length));
}

function padMathLine(line: string, width: number, alignment: "left" | "center" = "left"): string {
  const padding = Math.max(0, width - [...line].length);
  if (alignment === "left") return line + " ".repeat(padding);
  const left = Math.floor(padding / 2);
  return " ".repeat(left) + line + " ".repeat(padding - left);
}

function textLayout(text: string): MathLayout {
  const lines = text.split("\n");
  return { lines, baseline: lines.length - 1 };
}

/** Joins adjacent terms on a shared baseline, keeping the result in terminal cells. */
function joinMath(parts: MathLayout[], separator = "", widths = parts.map(layoutWidth)): MathLayout {
  if (!parts.length) return textLayout("");
  const above = Math.max(...parts.map((part) => part.baseline));
  const below = Math.max(...parts.map((part) => part.lines.length - part.baseline - 1));
  const lines = Array.from({ length: above + below + 1 }, (_unused, row) => parts.map((part, index) => {
    const partRow = row - (above - part.baseline);
    const width = widths[index] ?? layoutWidth(part);
    return partRow < 0 || partRow >= part.lines.length ? " ".repeat(width) : padMathLine(part.lines[partRow]!, width, "center");
  }).join(separator));
  return { lines, baseline: above };
}

function fractionLayout(numerator: MathLayout, denominator: MathLayout): MathLayout {
  const width = Math.max(1, layoutWidth(numerator), layoutWidth(denominator));
  return {
    lines: [
      ...numerator.lines.map((line) => padMathLine(line, width, "center")),
      "─".repeat(width),
      ...denominator.lines.map((line) => padMathLine(line, width, "center")),
    ],
    baseline: numerator.lines.length,
  };
}

function readEnvironment(text: string, index: number): { name: string; body: string; end: number } | undefined {
  const opening = /^\\begin\{([A-Za-z]+)\}/u.exec(text.slice(index));
  if (!opening) return undefined;
  const name = opening[1]!;
  const bodyStart = index + opening[0].length;
  const begin = `\\begin{${name}}`;
  const end = `\\end{${name}}`;
  let depth = 1;
  for (let at = bodyStart; at < text.length;) {
    if (text.startsWith(begin, at)) { depth += 1; at += begin.length; continue; }
    if (text.startsWith(end, at)) {
      depth -= 1;
      if (depth === 0) return { name, body: text.slice(bodyStart, at), end: at + end.length };
      at += end.length;
      continue;
    }
    at += 1;
  }
  return undefined;
}

function splitMatrix(body: string): string[][] | undefined {
  if (/\\(?:begin|end)\{/u.test(body)) return undefined;
  const rows: string[][] = [];
  let cells: string[] = [];
  let cell = "";
  let depth = 0;
  for (let index = 0; index < body.length;) {
    const char = body[index]!;
    if (char === "{") { depth += 1; cell += char; index += 1; continue; }
    if (char === "}") { depth -= 1; cell += char; index += 1; continue; }
    if (depth === 0 && body.startsWith("\\\\", index)) {
      cells.push(cell.trim());
      rows.push(cells);
      cells = [];
      cell = "";
      index += 2;
      continue;
    }
    if (depth === 0 && char === "&") {
      cells.push(cell.trim());
      cell = "";
      index += 1;
      continue;
    }
    cell += char;
    index += 1;
  }
  if (depth !== 0) return undefined;
  cells.push(cell.trim());
  if (cells.length === 1 && cells[0] === "" && rows.length === 0) return undefined;
  rows.push(cells);
  if (rows.length > 32 || rows.some((row) => row.length > 32)) return undefined;
  return rows;
}

function matrixLayout(name: string, rows: string[][]): MathLayout | undefined {
  const grid: MathLayout[][] = [];
  for (const row of rows) {
    const cells = row.map((cell) => layoutExpression(cell));
    if (cells.some((cell) => cell === undefined)) return undefined;
    grid.push(cells as MathLayout[]);
  }
  if (grid.some((row) => row.length !== grid[0]!.length)) return undefined;
  const columnWidths = Array.from({ length: Math.max(...grid.map((row) => row.length)) }, (_unused, column) =>
    Math.max(...grid.map((row) => layoutWidth(row[column] ?? textLayout("")))));
  const renderedRows = grid.map((row) => joinMath(row, "  ", columnWidths));
  const width = Math.max(...renderedRows.map(layoutWidth));
  const lines = renderedRows.flatMap((row) => row.lines.map((line) => padMathLine(line, width)));
  let left = "";
  let right = "";
  if (name === "pmatrix") [left, right] = ["(", ")"];
  if (name === "bmatrix") [left, right] = ["[", "]"];
  if (name === "Bmatrix") [left, right] = ["{", "}"];
  if (name === "vmatrix") [left, right] = ["|", "|"];
  if (name === "Vmatrix") [left, right] = ["‖", "‖"];
  const boxed = lines.map((line) => `${left}${line}${right}`);
  return { lines: boxed, baseline: Math.floor(boxed.length / 2) };
}

function readOptionalRoot(source: string, index: number): { value: string; end: number } | undefined {
  if (source[index] !== "[") return undefined;
  let depth = 0;
  for (let at = index; at < source.length; at += 1) {
    if (source[at] === "[") depth += 1;
    else if (source[at] === "]" && --depth === 0) return { value: source.slice(index + 1, at), end: at + 1 };
  }
  return undefined;
}

function layoutExpression(source: string): MathLayout | undefined {
  const parts: MathLayout[] = [];
  let literal = "";
  const flush = () => {
    if (literal) parts.push(textLayout(latexToUnicode(literal)));
    literal = "";
  };
  for (let index = 0; index < source.length;) {
    const fraction = /^\\(?:frac|dfrac|tfrac)\b/u.exec(source.slice(index));
    if (fraction) {
      flush();
      const numerator = readArgument(source, index + fraction[0].length);
      const denominator = readArgument(source, numerator.end);
      if (!numerator.body.trim() || !denominator.body.trim()) return undefined;
      const top = layoutExpression(numerator.body);
      const bottom = layoutExpression(denominator.body);
      if (!top || !bottom) return undefined;
      parts.push(fractionLayout(top, bottom));
      index = denominator.end;
      continue;
    }
    const root = /^\\sqrt\b/u.exec(source.slice(index));
    if (root) {
      flush();
      let argumentAt = index + root[0].length;
      const rootIndex = readOptionalRoot(source, argumentAt);
      if (rootIndex) argumentAt = rootIndex.end;
      else if (source[argumentAt] === "[") return undefined;
      const argument = readArgument(source, argumentAt);
      if (!argument.body.trim()) return undefined;
      const inner = layoutExpression(argument.body);
      if (!inner) return undefined;
      const width = layoutWidth(inner);
      const prefix = rootIndex ? `${latexToUnicode(rootIndex.value)}√` : "√";
      if (inner.lines.length === 1 && width <= 1) parts.push(textLayout(`${prefix}${inner.lines[0]}`));
      else parts.push({
        lines: [`${prefix}${"¯".repeat(Math.max(1, width - 1))}`, ...inner.lines.map((line) => ` ${line}`)],
        baseline: inner.baseline + 1,
      });
      index = argument.end;
      continue;
    }
    if (source.startsWith("\\begin{", index)) {
      flush();
      const environment = readEnvironment(source, index);
      if (!environment || !MATRIX_ENVIRONMENTS.has(environment.name)) return undefined;
      const rows = splitMatrix(environment.body);
      if (!rows) return undefined;
      const rendered = matrixLayout(environment.name, rows);
      if (!rendered) return undefined;
      parts.push(rendered);
      index = environment.end;
      continue;
    }
    const argumentCommand = /^\\([A-Za-z]+)\b/u.exec(source.slice(index));
    if (argumentCommand && COMMANDS_WITH_ARGUMENTS.has(argumentCommand[1]!)) {
      flush();
      const argument = readArgument(source, index + argumentCommand[0].length);
      if (!argument.body.trim()) return undefined;
      parts.push(layoutExpression(argument.body) ?? textLayout(latexToUnicode(argument.body)));
      index = argument.end;
      continue;
    }
    literal += source[index]!;
    index += 1;
  }
  flush();
  return joinMath(parts);
}

/** Adds bounded multi-line terminal layout for fractions, roots and matrix environments. */
export function latexToTerminalText(source: string): string | undefined {
  if (!terminalMathSupported(source)) return undefined;
  if (!/\\(?:frac|dfrac|tfrac|sqrt|begin)\b/u.test(source)) return latexToUnicode(source);
  const layout = layoutExpression(source);
  if (!layout || layout.lines.length > MAX_LAYOUT_LINES || layoutWidth(layout) > MAX_LAYOUT_WIDTH) return undefined;
  return layout.lines.map((line) => line.trimEnd()).join("\n");
}
