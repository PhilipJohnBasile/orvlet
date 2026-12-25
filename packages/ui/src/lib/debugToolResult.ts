/**
 * Reads the Debug tool's result text (specs/debugging.md "Result text"): a header line
 * `Session <id> (<adapter>): <state>[ (<reason>) at <path>:<line> in <frame>]`, then sections that
 * start with `<Title>:` at column 0 and list items indented by two spaces. Text that does not
 * follow the layout is kept as plain notes, never dropped.
 */

export interface DebugResultHeader {
  sessionId: string;
  adapter: string;
  state: string;
  reason?: string;
  path?: string;
  line?: number;
  frame?: string;
  exitCode?: number;
}

export interface DebugFrameRow {
  id: string;
  name: string;
  location?: string;
}

export interface DebugVariableRow {
  name: string;
  type?: string;
  value: string;
  reference?: number;
}

export type DebugResultSection =
  | { kind: "stack"; title: string; frames: DebugFrameRow[] }
  | { kind: "variables"; title: string; variables: DebugVariableRow[] }
  | { kind: "text"; title: string; lines: string[] };

export interface DebugToolResult {
  header?: DebugResultHeader;
  /** Lines outside any section, for example "The program is still running after 30 s." */
  notes: string[];
  sections: DebugResultSection[];
}

const HEADER = /^Session (\S+) \(([^)]+)\): (\w+)(?: \(([^)]*)\))?(?: at (.+):(\d+))?(?: in (.+))?$/u;
const SECTION = /^([A-Z][^:]{0,80}):$/u;
const FRAME = /^#(\S+) (.+?)(?: {2}(.+))?$/u;
const VARIABLE = /^(.+?)(?: \(([^()]*)\))? = (.*?)(?: \[ref (\d+)\])?$/u;
const TEXT_SECTIONS = new Set(["Output", "Ended", "Breakpoints", "Threads", "Sessions"]);

export function parseDebugToolResult(text: string): DebugToolResult {
  const lines = text.replace(/\r\n/gu, "\n").split("\n");
  const result: DebugToolResult = { notes: [], sections: [] };
  let current: { title: string; items: string[] } | undefined;
  const flush = () => {
    if (current) result.sections.push(toSection(current.title, current.items));
    current = undefined;
  };
  lines.forEach((line, index) => {
    if (index === 0) {
      const header = parseHeader(line);
      if (header) {
        result.header = header;
        return;
      }
    }
    const section = SECTION.exec(line);
    if (section) {
      flush();
      current = { title: section[1]!, items: [] };
      return;
    }
    if (current && line.startsWith("  ")) {
      current.items.push(line.slice(2));
      return;
    }
    flush();
    if (line.trim().length > 0) result.notes.push(line);
  });
  flush();
  return result;
}

function parseHeader(line: string): DebugResultHeader | undefined {
  const match = HEADER.exec(line);
  if (!match) return undefined;
  const [, sessionId, adapter, state, detail, path, lineNumber, frame] = match;
  const exit = detail ? /^exit code (-?\d+)$/u.exec(detail) : null;
  return {
    sessionId: sessionId!,
    adapter: adapter!,
    state: state!,
    ...(detail && !exit ? { reason: detail } : {}),
    ...(exit ? { exitCode: Number(exit[1]) } : {}),
    ...(path ? { path } : {}),
    ...(lineNumber ? { line: Number(lineNumber) } : {}),
    ...(frame ? { frame } : {}),
  };
}

function toSection(title: string, items: string[]): DebugResultSection {
  if (title === "Stack" || title.startsWith("Stack (")) {
    const frames = items.map((item) => FRAME.exec(item));
    if (frames.every(Boolean)) {
      return {
        kind: "stack",
        title,
        frames: frames.map((match) => ({ id: match![1]!, name: match![2]!, ...(match![3] ? { location: match![3] } : {}) })),
      };
    }
  }
  if (!TEXT_SECTIONS.has(title) && !title.startsWith("Scopes")) {
    const variables = items.map((item) => VARIABLE.exec(item));
    if (items.length > 0 && variables.every(Boolean)) {
      return {
        kind: "variables",
        title,
        variables: variables.map((match) => ({
          name: match![1]!,
          ...(match![2] ? { type: match![2] } : {}),
          value: match![3]!,
          ...(match![4] ? { reference: Number(match![4]) } : {}),
        })),
      };
    }
  }
  return { kind: "text", title, lines: items };
}

/** Short subject for the card's summary line, from the tool input. */
export function describeDebugInput(input: unknown): { action: string; subject?: string } {
  const record = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  const action = typeof record.action === "string" ? record.action : "debug";
  const text = (key: string) => (typeof record[key] === "string" && (record[key] as string).length > 0 ? (record[key] as string) : undefined);
  const leaf = (path: string) => path.split(/[\\/]/u).pop() ?? path;
  switch (action) {
    case "launch": {
      const program = text("program");
      const args = Array.isArray(record.args) ? record.args.filter((arg) => typeof arg === "string").join(" ") : "";
      return { action, ...(program ? { subject: `${leaf(program)}${args ? ` ${args}` : ""}` } : {}) };
    }
    case "attach":
      return {
        action,
        ...(typeof record.pid === "number"
          ? { subject: `process ${record.pid}` }
          : text("host") && typeof record.port === "number"
            ? { subject: `${text("host")}:${record.port}` }
            : {}),
      };
    case "set_breakpoint":
    case "remove_breakpoint": {
      const file = text("file");
      const fn = text("function");
      const subject = fn ?? (file && typeof record.line === "number" ? `${leaf(file)}:${record.line}` : undefined);
      return { action, ...(subject ? { subject } : {}) };
    }
    case "evaluate":
      return { action, ...(text("expression") ? { subject: text("expression")! } : {}) };
    default:
      return { action };
  }
}
