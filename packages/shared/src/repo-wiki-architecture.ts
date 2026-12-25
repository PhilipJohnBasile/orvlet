/**
 * The repository wiki's architecture overview page (specs/repo-wiki.md, "Architecture overview",
 * ledger row 1619): the guide topics — project identity, execution paths, process boundaries,
 * data and state flow, configuration, extension points and risk areas — found by a deterministic
 * line scan of the included files, every entry cited as `path:line`. Pure: no model, no I/O.
 * A topic with no match says so; nothing is guessed.
 */
import type { RepoWikiCitation, RepoWikiFile, RepoWikiPage } from "./repo-wiki.js";

/** Page id of the overview; parenthesised like `(root)` so no top-level directory can collide. */
export const REPO_WIKI_ARCHITECTURE_PAGE_ID = "(architecture)";
export const REPO_WIKI_ARCHITECTURE_MAX_ENTRIES_PER_TOPIC = 10;

const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|go|rs|swift|kt|java|rb|php|cs|cpp|cc|c|h|m|mm|sh)$/u;

interface Topic {
  id: string;
  title: string;
  /** What the topic means, shown under its heading. */
  description: string;
  match: (line: string, path: string, lineIndex: number) => string | undefined;
}

function firstMatch(line: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(line);
  return match ? match[0].trim().slice(0, 60) : undefined;
}

const PROCESS_BOUNDARY =
  /\b(?:spawn|spawnSync|execFile|execFileSync|fork|execSync)\(|\bchild_process\b|\bnew Worker\(|\bipcMain\.\w+|\bipcRenderer\.\w+|\bcontextBridge\.\w+|\bpostMessage\(|\bfetch\(|\bhttps?\.(?:request|get|createServer)\(|\bnet\.(?:connect|createServer)\(|\bnew WebSocket\(|\bsubprocess\.\w+|\bProcess\(\)|\bURLSession\b/u;
const STATE_FLOW =
  /\b(?:writeFile|writeFileSync|appendFile|readFile|readFileSync|createWriteStream|rename)\(|\blocalStorage\.\w+|\bindexedDB\b|\bnew (?:Database|DatabaseSync)\(|\bsqlite3?\b|\bINSERT INTO\b|\bCREATE TABLE\b|\bcreateStore\(|\bnew EventEmitter\(|\bUserDefaults\b|\bopen\([^)]*["'][wa]\+?["']/u;
const CONFIG_READ = /\bprocess\.env\.[A-Za-z_][\w]*|\bprocess\.env\[|\bos\.environ\b|\bos\.getenv\(|\bgetenv\(|\bimport\.meta\.env\.\w+|\bProcessInfo\.processInfo\.environment\b/u;
const CONFIG_FILE = /^(?:[^/]+\.config\.[cm]?[jt]s|tsconfig(?:\.[\w-]+)?\.json|package\.json|pyproject\.toml|setup\.cfg|Cargo\.toml|go\.mod|Package\.swift|\.eslintrc(?:\.\w+)?|[^/]+\.(?:toml|ya?ml|ini))$/u;
const EXTENSION_POINT =
  /^\s*export\s+(?:interface|abstract\s+class)\s+[A-Za-z_$][\w$]*|^\s*(?:export\s+)?(?:async\s+)?function\s+(?:register|use|on|create)[A-Z]\w*Plugin\w*|^\s*(?:export\s+)?(?:async\s+)?function\s+register[A-Z]\w*|^\s*(?:public\s+)?protocol\s+[A-Z]\w*|^\s*pub\s+trait\s+[A-Z]\w*|^\s*def\s+register_\w+|^\s*class\s+\w+\((?:ABC|Protocol)\)/u;
const RISK = /\b(?:TODO|FIXME|HACK|XXX)\b|\beval\(|\bnew Function\(|\bdangerouslySetInnerHTML\b|\binnerHTML\s*=|\bshell:\s*true\b|\brejectUnauthorized:\s*false\b|--no-verify\b|\bshell=True\b|\bunsafe\s*\{/u;

const TOPICS: readonly Topic[] = [
  {
    id: "identity",
    title: "Project identity",
    description: "What the project calls itself: the README heading and the manifests' name and description.",
    match: (line, path) => {
      if (/^readme(?:\.\w+)?$/iu.test(path) && /^#\s+\S/u.test(line)) return line.replace(/^#\s+/u, "").trim().slice(0, 80);
      if ((path === "package.json" || path === "pyproject.toml" || path === "Cargo.toml") && /^\s*"?(?:name|description)"?\s*[:=]/u.test(line))
        return line.trim().replace(/,$/u, "").slice(0, 100);
      return undefined;
    },
  },
  {
    id: "execution",
    title: "Main execution paths",
    description: "Where execution starts: manifest entry points and scripts, and program entry functions.",
    match: (line, path) => {
      if (path.endsWith("package.json") && /^\s*"(?:main|bin|module|start|dev|serve|exports)"\s*:/u.test(line)) return line.trim().replace(/,$/u, "").slice(0, 100);
      if (!CODE_FILE.test(path)) return undefined;
      return firstMatch(line, /^\s*if\s+__name__\s*==\s*["']__main__["']|^\s*func\s+main\(\)|^\s*(?:pub\s+)?(?:async\s+)?fn\s+main\(\)|^\s*@main\b|\bapp\.whenReady\(|\bapp\.on\(["']ready["']|\bcreateRoot\(|\.listen\(\d|\bprogram\.parse\(|\bnew BrowserWindow\(/u);
    },
  },
  {
    id: "process",
    title: "Cross-process and network boundaries",
    description: "Lines that start or talk to another process, thread or host: child processes, workers, IPC, HTTP and sockets.",
    match: (line, path) => (CODE_FILE.test(path) ? firstMatch(line, PROCESS_BOUNDARY) : undefined),
  },
  {
    id: "state",
    title: "Data and state flow",
    description: "Where data is persisted or shared: file writes and reads, browser storage, databases, stores and event emitters.",
    match: (line, path) => (CODE_FILE.test(path) ? firstMatch(line, STATE_FLOW) : undefined),
  },
  {
    id: "configuration",
    title: "Configuration boundaries",
    description: "Where behavior is configured from outside the code: environment variables read, and configuration files.",
    match: (line, path, lineIndex) => {
      if (lineIndex === 0 && CONFIG_FILE.test(path)) return `configuration file ${path}`;
      return CODE_FILE.test(path) ? firstMatch(line, CONFIG_READ) : undefined;
    },
  },
  {
    id: "extension",
    title: "Extension points",
    description: "Declared interfaces, protocols, traits and registration functions other code plugs into.",
    match: (line, path) => (CODE_FILE.test(path) ? firstMatch(line, EXTENSION_POINT) : undefined),
  },
  {
    id: "risk",
    title: "Risk areas",
    description: "Marked unfinished work (TODO, FIXME, HACK) and constructs that need care: dynamic code, raw HTML, shell execution, disabled TLS checks.",
    match: (line, path) => (CODE_FILE.test(path) ? firstMatch(line, RISK) : undefined),
  },
];

export interface RepoWikiArchitectureTopic {
  id: string;
  title: string;
  entries: RepoWikiCitation[];
}

/**
 * Scans the included files (sorted by path) and keeps, per topic, the first match of each file
 * until the topic has its cap. Entries carry the matched text as `symbol`.
 */
export function scanRepoWikiArchitecture(files: readonly RepoWikiFile[]): RepoWikiArchitectureTopic[] {
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  return TOPICS.map((topic) => {
    const entries: RepoWikiCitation[] = [];
    for (const file of sorted) {
      if (entries.length >= REPO_WIKI_ARCHITECTURE_MAX_ENTRIES_PER_TOPIC) break;
      const lines = file.text.split("\n");
      for (const [index, line] of lines.entries()) {
        const label = topic.match(line, file.path, index);
        if (label) {
          entries.push({ path: file.path, line: index + 1, symbol: label });
          // Identity keeps every manifest line; the other topics take one line per file.
          if (topic.id !== "identity") break;
          if (entries.length >= REPO_WIKI_ARCHITECTURE_MAX_ENTRIES_PER_TOPIC) break;
        }
      }
    }
    return { id: topic.id, title: topic.title, entries };
  });
}

/** The overview page: one section per topic, every entry a `path:line` citation. */
export function buildRepoWikiArchitecturePage(files: readonly RepoWikiFile[]): RepoWikiPage {
  const topics = scanRepoWikiArchitecture(files);
  const body: string[] = [
    "# Architecture overview",
    "",
    "Found by a line scan of the included files; each entry cites the line it was found on. A topic without entries had no match.",
  ];
  for (const [index, topic] of topics.entries()) {
    body.push("", `## ${topic.title}`, "", TOPICS[index]!.description, "");
    if (topic.entries.length === 0) body.push("- No match found by the static scan.");
    for (const entry of topic.entries) body.push(`- ${entry.symbol.replace(/`/gu, "'")} — \`${entry.path}:${entry.line}\``);
  }
  return {
    id: REPO_WIKI_ARCHITECTURE_PAGE_ID,
    title: "Architecture overview",
    status: "done",
    body: body.join("\n"),
    citations: topics.flatMap((topic) => topic.entries),
    warnings: [],
  };
}
