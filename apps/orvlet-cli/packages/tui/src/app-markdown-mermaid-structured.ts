// Bounded semantic text views for common Mermaid diagram kinds. No parser callback, HTML renderer,
// terminal escape output, browser, or network behavior is used here.

const MAX_LABEL_CHARS = 60;

function label(value: string): string {
  const text = value.replace(/<br\s*\/?>/giu, " ").replace(/\s+/gu, " ").trim();
  return text.length > MAX_LABEL_CHARS ? `${text.slice(0, MAX_LABEL_CHARS - 1)}…` : text;
}

function bodyLines(source: string): string[] {
  return source.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line && !line.startsWith("%%")).slice(1);
}

function drawClassDiagram(lines: string[]): string | undefined {
  const classes = new Map<string, string[]>();
  const relations: string[] = [];
  let current: string | undefined;
  for (const line of lines) {
    const declaration = /^class\s+([\w.-]+)(?:\s+as\s+(.+?))?\s*(\{)?$/u.exec(line);
    if (declaration) {
      current = declaration[1]!;
      classes.set(current, []);
      if (declaration[2]) classes.set(current, [`alias: ${label(declaration[2])}`]);
      if (!declaration[3]) current = undefined;
      continue;
    }
    if (line === "}") {
      if (!current) return undefined;
      current = undefined;
      continue;
    }
    const relation = /^([\w.-]+)\s+(<\|--|--\|>|<\|\.\.|\.\.\|>|<\.\.>|\.\.>|<\.\.|\*--|--\*|o--|--o|--|\.\.)\s+([\w.-]+)(?:\s*:\s*(.*))?$/u.exec(line);
    if (relation) {
      const [, from, operator, to, description] = relation;
      relations.push(`Relation: ${from} ${operator} ${to}${description ? ` · ${label(description)}` : ""}`);
      continue;
    }
    const member = /^([\w.-]+)\s*:\s*(.+)$/u.exec(line);
    if (member && classes.has(member[1]!)) {
      classes.get(member[1]!)!.push(label(member[2]!));
      continue;
    }
    if (current && !line.startsWith("<<") && line) {
      classes.get(current)!.push(label(line));
      continue;
    }
    if (/^(direction\s+(?:TB|BT|LR|RL)|namespace\s+.+|hideEmptyMembers)$/iu.test(line)) continue;
    return undefined;
  }
  if (current || (!classes.size && !relations.length)) return undefined;
  const out = [...classes].map(([name, members]) => [`Class ${label(name)}`, ...members.map((item) => `  ${item}`)].join("\n"));
  return [...out, ...relations].join("\n");
}

function drawErDiagram(lines: string[]): string | undefined {
  const entities = new Map<string, string[]>();
  const relations: string[] = [];
  let current: string | undefined;
  const cardinality = String.raw`(?:\|\||\|o|o\||\|\{|\|\}|\}\||\}o|o\{|\}\{)`;
  const relationPattern = new RegExp(`^([\\w.-]+)\\s+(${cardinality})(--|\\.\\.)(${cardinality})\\s+([\\w.-]+)(?:\\s*:\\s*(.*))?$`, "u");
  for (const line of lines) {
    const entity = /^([\w.-]+)\s*\{\s*$/u.exec(line);
    if (entity) {
      if (current) return undefined;
      current = entity[1]!;
      entities.set(current, []);
      continue;
    }
    if (line === "}") {
      if (!current) return undefined;
      current = undefined;
      continue;
    }
    const relation = relationPattern.exec(line);
    if (relation) {
      const [, from, left, edge, right, to, description] = relation;
      relations.push(`${from} ${left}${edge}${right} ${to}${description ? ` · ${label(description)}` : ""}`);
      continue;
    }
    if (current) {
      entities.get(current)!.push(label(line));
      continue;
    }
    if (/^(direction\s+(?:TB|BT|LR|RL))$/iu.test(line)) continue;
    return undefined;
  }
  if (current || (!entities.size && !relations.length)) return undefined;
  const out = [...entities].map(([name, fields]) => [`Entity ${label(name)}`, ...fields.map((field) => `  ${field}`)].join("\n"));
  return [...out, ...relations].join("\n");
}

function drawStateDiagram(lines: string[]): string | undefined {
  const aliases = new Map<string, string>();
  const out: string[] = [];
  let depth = 0;
  for (const line of lines) {
    const state = /^state\s+"(.+?)"\s+as\s+([\w.-]+)$/u.exec(line);
    if (state) {
      aliases.set(state[2]!, label(state[1]!));
      out.push(`State ${state[2]}: ${label(state[1]!)}`);
      continue;
    }
    const composite = /^state\s+([\w.-]+)\s*\{$/u.exec(line);
    if (composite) {
      out.push(`${"  ".repeat(depth)}State ${label(composite[1]!)} {`);
      depth += 1;
      continue;
    }
    if (line === "}") {
      if (!depth) return undefined;
      depth -= 1;
      out.push(`${"  ".repeat(depth)}}`);
      continue;
    }
    const transition = /^(.+?)\s+-->\s+(.+?)(?:\s*:\s*(.*))?$/u.exec(line);
    if (transition) {
      const [, from, to, description] = transition;
      const source = aliases.get(from!) ?? label(from!);
      const destination = aliases.get(to!) ?? label(to!);
      out.push(`${"  ".repeat(depth)}${source} ──▶ ${destination}${description ? ` · ${label(description)}` : ""}`);
      continue;
    }
    const note = /^note\s+(?:left|right)\s+of\s+([\w.-]+)\s*:\s*(.*)$/iu.exec(line);
    if (note) {
      out.push(`${"  ".repeat(depth)}Note ${note[1]}: ${label(note[2]!)}`);
      continue;
    }
    if (/^direction\s+(?:TB|BT|LR|RL)$/iu.test(line)) continue;
    return undefined;
  }
  return depth === 0 && out.length ? out.join("\n") : undefined;
}

function drawPie(header: string, lines: string[]): string | undefined {
  const directive = /^pie(?:\s+showData)?(?:\s+title\s+(.+))?$/iu.exec(header.trim());
  if (!directive) return undefined;
  let title = directive[1] ? label(directive[1]) : "";
  const slices: string[] = [];
  for (const line of lines) {
    const titleMatch = /^title\s+(.+)$/iu.exec(line);
    if (titleMatch) { title = label(titleMatch[1]!); continue; }
    if (/^showData$/iu.test(line)) continue;
    const slice = /^\s*["']?(.+?)["']?\s*:\s*(\d+(?:\.\d+)?)\s*$/u.exec(line);
    if (!slice || !Number.isFinite(Number(slice[2]))) return undefined;
    slices.push(`${label(slice[1]!)}: ${slice[2]}`);
  }
  return slices.length ? [title && `Pie · ${title}`, ...slices.map((slice) => `  • ${slice}`)].filter(Boolean).join("\n") : undefined;
}

function drawGantt(lines: string[]): string | undefined {
  const out: string[] = [];
  let tasks = 0;
  for (const line of lines) {
    const section = /^section\s+(.+)$/iu.exec(line);
    if (section) { out.push(`Section · ${label(section[1]!)}`); continue; }
    if (/^(title|dateFormat|axisFormat|excludes|todayMarker|weekday|tickInterval)\b/iu.test(line)) continue;
    const task = /^(.+?)\s*:\s*(.+?)\s*$/u.exec(line);
    if (!task) return undefined;
    out.push(`  ${label(task[1]!)} — ${label(task[2]!)}`);
    tasks += 1;
  }
  return tasks ? out.join("\n") : undefined;
}

function drawJourney(lines: string[]): string | undefined {
  const out: string[] = [];
  let entries = 0;
  for (const line of lines) {
    const section = /^section\s+(.+)$/iu.exec(line);
    if (section) { out.push(`Section · ${label(section[1]!)}`); continue; }
    if (/^title\s+/iu.test(line)) continue;
    const task = /^(.+?)\s*:\s*([1-5])\s*:\s*(.*?)\s*$/u.exec(line);
    if (!task) return undefined;
    const actors = task[3] ? ` · ${label(task[3])}` : "";
    out.push(`  ${label(task[1]!)} — ${task[2]}/5${actors}`);
    entries += 1;
  }
  return entries ? out.join("\n") : undefined;
}

function drawTimeline(lines: string[]): string | undefined {
  const out: string[] = [];
  let events = 0;
  for (const line of lines) {
    const section = /^section\s+(.+)$/iu.exec(line);
    if (section) { out.push(`Section · ${label(section[1]!)}`); continue; }
    if (/^title\s+/iu.test(line)) continue;
    const event = /^(.*?)\s*:\s*(.+)$/u.exec(line);
    if (!event) return undefined;
    out.push(`  ${label(event[1] || "Event")} — ${label(event[2]!)}`);
    events += 1;
  }
  return events ? out.join("\n") : undefined;
}

function drawGitGraph(lines: string[]): string | undefined {
  const branches = new Map<string, string[]>();
  let current = "main";
  branches.set(current, []);
  for (const line of lines) {
    const command = /^(commit|branch|checkout|merge|reset|cherry-pick)\b(?:\s+(.*))?$/u.exec(line);
    if (!command) return undefined;
    const [, action, detail = ""] = command;
    if (action === "branch") {
      const name = detail.trim();
      if (!name || branches.has(name)) return undefined;
      branches.set(name, []);
      continue;
    }
    if (action === "checkout") {
      current = detail.trim();
      if (!branches.has(current)) return undefined;
      continue;
    }
    if (action === "commit") branches.get(current)!.push(`• ${label(detail || "commit")}`);
    else branches.get(current)!.push(`↳ ${action} ${label(detail)}`.trimEnd());
  }
  if (![...branches.values()].some((commits) => commits.length)) return undefined;
  return [...branches].map(([name, commits]) => [`${name}:`, ...commits.map((commit) => `  ${commit}`)].join("\n")).join("\n");
}

function drawXyChart(lines: string[]): string | undefined {
  const out: string[] = [];
  let series = 0;
  for (const line of lines) {
    const axis = /^(x-axis|y-axis)(?:\s+(.*))?$/iu.exec(line);
    if (axis) { out.push(`${axis[1]!.toUpperCase()}${axis[2] ? ` · ${label(axis[2])}` : ""}`); continue; }
    const data = /^(bar|line)\s*\[\s*([\d.,\s+-]+)\s*\]$/iu.exec(line);
    if (!data) return undefined;
    const values = data[2]!.split(",").map((value) => value.trim());
    if (values.some((value) => !value || !Number.isFinite(Number(value)))) return undefined;
    out.push(`${data[1]!.toLowerCase()}: ${values.join(" · ")}`);
    series += 1;
  }
  return series ? out.join("\n") : undefined;
}

/** Semantic text renderers for common Mermaid kinds beyond flowcharts and sequence diagrams. */
export function structuredMermaidToText(source: string): string | undefined {
  const header = source.split(/\r?\n/u).map((line) => line.trim()).find((line) => line && !line.startsWith("%%")) ?? "";
  const kind = header.split(/\s/u)[0]?.toLowerCase();
  const lines = bodyLines(source);
  switch (kind) {
    case "classdiagram": return drawClassDiagram(lines);
    case "erdiagram": return drawErDiagram(lines);
    case "statediagram":
    case "statediagram-v2": return drawStateDiagram(lines);
    case "pie": return drawPie(header, lines);
    case "gantt": return drawGantt(lines);
    case "journey": return drawJourney(lines);
    case "timeline": return drawTimeline(lines);
    case "gitgraph": return drawGitGraph(lines);
    case "xychart-beta": return drawXyChart(lines);
    default: return undefined;
  }
}
