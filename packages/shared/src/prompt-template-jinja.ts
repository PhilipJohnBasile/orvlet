/* eslint-disable max-lines -- The Jinja-compatible tokenizer, expression parser and renderer stay together so their precedence and scoping rules are auditable in one place. */
// A small, side-effect-free Jinja-compatible renderer for prompt template overrides
// (specs/prompt-templates.md). It supports the subset prompt authors need in a system prompt:
// {{ expressions }}, filters, {% if %}/{% elif %}/{% else %}/{% endif %},
// {% for %} over arrays and project-variable maps, and {# comments #}. It never evaluates
// JavaScript and never renders a value twice.

type Value = unknown;
type Context = Record<string, unknown>;
type Evaluator = (context: Context) => Value;

interface Token {
  kind: "text" | "expression" | "tag" | "comment";
  source: string;
  content: string;
}

interface IfBranch {
  condition: Evaluator | null;
  body: Node[];
}

type Node =
  | { kind: "text"; text: string }
  | { kind: "expression"; raw: string; evaluator: Evaluator }
  | { kind: "if"; branches: IfBranch[] }
  | { kind: "for"; names: string[]; iterable: Evaluator; body: Node[]; elseBody: Node[] };

class TemplateSyntaxError extends Error {}

const EXPRESSION_OPERATORS = new Set(["==", "!=", ">=", "<=", ">", "<", "|", "(", ")", "[", "]", ",", "."]);

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  let textStart = 0;
  const flushText = (end: number) => {
    if (end > textStart) tokens.push({ kind: "text", source: text.slice(textStart, end), content: text.slice(textStart, end) });
  };
  while (index < text.length) {
    if (text.startsWith("{{", index)) {
      // A literal opening brace followed by a real expression, e.g. "{{{workspace}}}",
      // keeps the outer brace and renders the inner expression.
      if (text[index + 2] === "{") {
        index += 1;
        continue;
      }
      const close = text.indexOf("}}", index + 2);
      if (close < 0) break;
      flushText(index);
      tokens.push({
        kind: "expression",
        source: text.slice(index, close + 2),
        content: text.slice(index + 2, close),
      });
      index = close + 2;
      textStart = index;
      continue;
    }
    if (text.startsWith("{%", index)) {
      const close = text.indexOf("%}", index + 2);
      if (close < 0) break;
      flushText(index);
      tokens.push({ kind: "tag", source: text.slice(index, close + 2), content: text.slice(index + 2, close) });
      index = close + 2;
      textStart = index;
      continue;
    }
    if (text.startsWith("{#", index)) {
      const close = text.indexOf("#}", index + 2);
      if (close < 0) break;
      flushText(index);
      tokens.push({ kind: "comment", source: text.slice(index, close + 2), content: "" });
      index = close + 2;
      textStart = index;
      continue;
    }
    index += 1;
  }
  flushText(text.length);
  return tokens;
}

function expressionTokens(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index]!;
    if (/\s/u.test(char)) {
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      const quote = char;
      let value = "";
      index += 1;
      while (index < source.length && source[index] !== quote) {
        if (source[index] === "\\" && index + 1 < source.length) {
          const next = source[index + 1]!;
          value += next === "n" ? "\n" : next === "t" ? "\t" : next;
          index += 2;
          continue;
        }
        value += source[index];
        index += 1;
      }
      if (source[index] !== quote) throw new TemplateSyntaxError("Unclosed string");
      index += 1;
      tokens.push({ kind: "text", source: JSON.stringify(value), content: value });
      continue;
    }
    if (/[0-9]/u.test(char)) {
      let value = char;
      index += 1;
      while (index < source.length && /[0-9.]/u.test(source[index]!)) {
        value += source[index];
        index += 1;
      }
      tokens.push({ kind: "text", source: value, content: value });
      continue;
    }
    if (/[A-Za-z_]/u.test(char)) {
      let value = char;
      index += 1;
      while (index < source.length && /[A-Za-z0-9_]/u.test(source[index]!)) {
        value += source[index];
        index += 1;
      }
      tokens.push({ kind: "text", source: value, content: value });
      continue;
    }
    const pair = source.slice(index, index + 2);
    if (EXPRESSION_OPERATORS.has(pair)) {
      tokens.push({ kind: "tag", source: pair, content: pair });
      index += 2;
      continue;
    }
    if (EXPRESSION_OPERATORS.has(char)) {
      tokens.push({ kind: "tag", source: char, content: char });
      index += 1;
      continue;
    }
    throw new TemplateSyntaxError(`Unexpected ${char}`);
  }
  return tokens;
}

class ExpressionParser {
  private index = 0;
  constructor(private readonly tokens: Token[]) {}

  parse(): Evaluator {
    const value = this.parseOr();
    if (this.index !== this.tokens.length) throw new TemplateSyntaxError("Trailing expression");
    return value;
  }

  private peek(): string | null {
    return this.tokens[this.index]?.source ?? null;
  }

  private take(): Token {
    const token = this.tokens[this.index];
    if (!token) throw new TemplateSyntaxError("Unexpected end");
    this.index += 1;
    return token;
  }

  private is(value: string): boolean {
    return this.peek() === value;
  }

  private parseOr(): Evaluator {
    let left = this.parseAnd();
    while (this.peek() === "or") {
      this.take();
      const right = this.parseAnd();
      const previous = left;
      left = (context) => Boolean(previous(context)) || Boolean(right(context));
    }
    return left;
  }

  private parseAnd(): Evaluator {
    let left = this.parseNot();
    while (this.peek() === "and") {
      this.take();
      const right = this.parseNot();
      const previous = left;
      left = (context) => Boolean(previous(context)) && Boolean(right(context));
    }
    return left;
  }

  private parseNot(): Evaluator {
    if (this.peek() === "not") {
      this.take();
      const value = this.parseNot();
      return (context) => !value(context);
    }
    return this.parseComparison();
  }

  private parseComparison(): Evaluator {
    let left = this.parseFilter();
    const operator = this.peek();
    if (operator === "is") {
      this.take();
      const negated = this.peek() === "not";
      if (negated) this.take();
      const test = this.take().source;
      return (context) => {
        const value = left(context);
        const result =
          test === "defined"
            ? value !== undefined
            : test === "none"
              ? value === null || value === undefined
              : test === "string"
                ? typeof value === "string"
                : Boolean(value);
        return negated ? !result : result;
      };
    }
    if (operator === "not" && this.tokens[this.index + 1]?.source === "in") {
      this.take();
      this.take();
      const right = this.parseFilter();
      return (context) => {
        const haystack = right(context);
        const needle = left(context);
        return Array.isArray(haystack) ? !haystack.includes(needle) : !(String(needle) in Object(haystack));
      };
    }
    if (
      operator === "==" ||
      operator === "!=" ||
      operator === ">=" ||
      operator === "<=" ||
      operator === ">" ||
      operator === "<" ||
      operator === "in"
    ) {
      this.take();
      const right = this.parseFilter();
      return (context) => {
        const a = left(context) as string | number;
        const b = right(context) as string | number;
        switch (operator) {
          case "==":
            return a === b;
          case "!=":
            return a !== b;
          case ">=":
            return a >= b;
          case "<=":
            return a <= b;
          case ">":
            return a > b;
          case "<":
            return a < b;
          default:
            return Array.isArray(b) ? b.includes(a) : String(a) in Object(b);
        }
      };
    }
    return left;
  }

  private parseFilter(): Evaluator {
    let value = this.parsePrimary();
    while (this.peek() === "|") {
      this.take();
      const name = this.take().source;
      const args: Evaluator[] = [];
      if (this.peek() === "(") {
        this.take();
        while (!this.is(")")) {
          args.push(this.parseOr());
          if (this.is(",")) this.take();
        }
        this.take();
      }
      const input = value;
      value = (context) => applyFilter(name, input(context), args.map((arg) => arg(context)));
    }
    return value;
  }

  private parsePrimary(): Evaluator {
    const token = this.take();
    if (token.source === "(") {
      const value = this.parseOr();
      if (this.take().source !== ")") throw new TemplateSyntaxError("Expected )");
      return value;
    }
    let value: Evaluator;
    if (/^[0-9]/u.test(token.source)) {
      const number = Number(token.source);
      value = () => number;
    } else if (token.source === "true") {
      value = () => true;
    } else if (token.source === "false") {
      value = () => false;
    } else if (token.source === "none" || token.source === "None" || token.source === "null") {
      value = () => null;
    } else if (/^['"]/u.test(token.source)) {
      const text = JSON.parse(token.source) as string;
      value = () => text;
    } else {
      const name = token.source;
      value = (context) => context[name];
      while (this.peek() === ".") {
        this.take();
        const property = this.take().source;
        const previous = value;
        value = (context) => {
          const parent = previous(context) as Record<string, unknown> | undefined;
          return parent === undefined || parent === null ? undefined : parent[property];
        };
      }
      while (this.peek() === "[") {
        this.take();
        const index = this.parseOr();
        if (this.take().source !== "]") throw new TemplateSyntaxError("Expected ]");
        const previous = value;
        value = (context) => {
          const parent = previous(context) as Record<string, unknown> | undefined;
          return parent === undefined || parent === null ? undefined : parent[String(index(context))];
        };
      }
    }
    return value;
  }
}

function evaluateExpression(source: string): Evaluator {
  return new ExpressionParser(expressionTokens(source)).parse();
}

function applyFilter(name: string, value: Value, args: Value[]): Value {
  switch (name) {
    case "default":
      return value === undefined || value === null || value === "" ? args[0] : value;
    case "upper":
      return String(value ?? "").toUpperCase();
    case "lower":
      return String(value ?? "").toLowerCase();
    case "trim":
      return String(value ?? "").trim();
    case "length":
      if (Array.isArray(value) || typeof value === "string") return value.length;
      if (value && typeof value === "object") return Object.keys(value).length;
      return 0;
    case "replace":
      return String(value ?? "").split(String(args[0] ?? "")).join(String(args[1] ?? ""));
    case "join":
      return Array.isArray(value) ? value.map(String).join(String(args[0] ?? "")) : String(value ?? "");
    case "string":
      return String(value ?? "");
    default:
      return value;
  }
}

function parseNodes(tokens: Token[], start: number, stops: ReadonlySet<string>): { nodes: Node[]; index: number; stop: string | null } {
  const nodes: Node[] = [];
  let index = start;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.kind === "text" || token.kind === "comment") {
      if (token.kind === "text") nodes.push({ kind: "text", text: token.content });
      index += 1;
      continue;
    }
    if (token.kind === "expression") {
      let evaluator: Evaluator;
      try {
        evaluator = evaluateExpression(token.content);
      } catch {
        nodes.push({ kind: "text", text: token.source });
        index += 1;
        continue;
      }
      nodes.push({ kind: "expression", raw: token.source, evaluator });
      index += 1;
      continue;
    }
    const content = token.content.trim();
    const keyword = content.split(/\s+/u)[0] ?? "";
    if (stops.has(keyword)) return { nodes, index, stop: keyword };
    if (keyword === "if") {
      const branches: IfBranch[] = [];
      let condition: Evaluator | null = null;
      try {
        condition = evaluateExpression(content.slice(2).trim());
      } catch {
        nodes.push({ kind: "text", text: token.source });
        index += 1;
        continue;
      }
      branches.push({ condition, body: [] });
      index += 1;
      while (index < tokens.length) {
        const body = parseNodes(tokens, index, new Set(["elif", "else", "endif"]));
        branches[branches.length - 1]!.body = body.nodes;
        index = body.index;
        if (body.stop === null) {
          nodes.push({ kind: "text", text: token.source });
          break;
        }
        const stopToken = tokens[index]!;
        const stopContent = stopToken.content.trim();
        index += 1;
        if (body.stop === "elif") {
          try {
            branches.push({ condition: evaluateExpression(stopContent.slice(4).trim()), body: [] });
          } catch {
            break;
          }
          continue;
        }
        if (body.stop === "else") {
          branches.push({ condition: null, body: [] });
          continue;
        }
        break;
      }
      nodes.push({ kind: "if", branches });
      continue;
    }
    if (keyword === "for") {
      const match = /^for\s+(.+?)\s+in\s+([\s\S]+)$/u.exec(content);
      if (!match) {
        nodes.push({ kind: "text", text: token.source });
        index += 1;
        continue;
      }
      const names = match[1]!.split(",").map((name) => name.trim()).filter(Boolean);
      let iterable: Evaluator;
      try {
        iterable = evaluateExpression(match[2]!);
      } catch {
        nodes.push({ kind: "text", text: token.source });
        index += 1;
        continue;
      }
      index += 1;
      const body = parseNodes(tokens, index, new Set(["else", "endfor"]));
      index = body.index;
      let elseBody: Node[] = [];
      if (body.stop === "else") {
        index += 1;
        const alternative = parseNodes(tokens, index, new Set(["endfor"]));
        elseBody = alternative.nodes;
        index = alternative.index;
      }
      if (body.stop !== null) index += 1;
      nodes.push({ kind: "for", names, iterable, body: body.nodes, elseBody });
      continue;
    }
    // Unknown or malformed tags stay as written; they never break the prompt.
    nodes.push({ kind: "text", text: token.source });
    index += 1;
  }
  return { nodes, index, stop: null };
}

function stringify(value: Value): string {
  if (value === undefined || value === null) return "";
  if (Array.isArray(value)) return value.map(stringify).join(", ");
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function renderNodes(nodes: Node[], context: Context): string {
  let output = "";
  for (const node of nodes) {
    if (node.kind === "text") {
      output += node.text;
      continue;
    }
    if (node.kind === "expression") {
      try {
        const value = node.evaluator(context);
        output += value === undefined ? node.raw : stringify(value);
      } catch {
        output += node.raw;
      }
      continue;
    }
    if (node.kind === "if") {
      const branch = node.branches.find((entry) => entry.condition === null || Boolean(entry.condition(context)));
      if (branch) output += renderNodes(branch.body, context);
      continue;
    }
    if (node.kind === "for") {
      const iterable = node.iterable(context);
      const items: Value[] = [];
      if (Array.isArray(iterable)) items.push(...iterable);
      else if (iterable && typeof iterable === "object") {
        for (const [key, value] of Object.entries(iterable)) {
          items.push(node.names.length > 1 ? [key, value] : key);
        }
      }
      if (items.length === 0) {
        output += renderNodes(node.elseBody, context);
        continue;
      }
      items.forEach((item, index) => {
        const scope: Context = { ...context };
        if (node.names.length > 1 && Array.isArray(item)) {
          node.names.forEach((name, position) => (scope[name] = item[position]));
        } else {
          scope[node.names[0] ?? "item"] = item;
        }
        scope.loop = {
          index: index + 1,
          index0: index,
          first: index === 0,
          last: index === items.length - 1,
          length: items.length,
        };
        output += renderNodes(node.body, scope);
      });
    }
  }
  return output;
}

/** Render a Jinja-compatible prompt template. A malformed block leaves the whole text unchanged. */
export function renderJinjaTemplate(text: string, context: Context): string {
  try {
    const tokens = tokenize(text);
    const parsed = parseNodes(tokens, 0, new Set());
    return renderNodes(parsed.nodes, context);
  } catch {
    return text;
  }
}
