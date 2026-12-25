/* eslint-disable max-lines -- SSH config alias parsing flow includes scanning, parsing, and controlled execution, temporarily kept in the same file. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { glob, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import type { SSHConfigAliasOption } from "@orvlet/shared";

const CACHE_TTL_MS = 30_000;
const MAX_ALIAS_COUNT = 200;
const SSH_G_TIMEOUT_MS = 1_500;
const SSH_G_CONCURRENCY = 3;
const MAX_INCLUDE_DEPTH = 8;

interface ParsedDirective {
  key: string;
  value: string;
}

interface ParsedBlock {
  patterns: string[];
  directives: ParsedDirective[];
  source: string;
  fromHostDirective: boolean;
}

interface AliasMeta {
  alias: string;
  source: string;
}

let aliasCache: {
  expiresAt: number;
  options: SSHConfigAliasOption[];
} | null = null;

function cloneAliasOptions(options: SSHConfigAliasOption[]): SSHConfigAliasOption[] {
  return options.map((option) => ({ ...option }));
}

function isConnectableAliasPattern(pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) {
    return false;
  }

  if (trimmed === "*" || trimmed.startsWith("!")) {
    return false;
  }

  return !/[?*[\\\]]/.test(trimmed);
}

function stripInlineComment(line: string): string {
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < line.length; i += 1) {
    const char = line.charAt(i);
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "#") {
      return line.slice(0, i);
    }
  }

  return line;
}

function splitSshTokens(line: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < line.length; i += 1) {
    const char = line.charAt(i);
    if (quote) {
      if (char === "\\") {
        const nextChar = line.charAt(i + 1);
        if (!nextChar) {
          current += "\\";
          continue;
        }
        if (nextChar === quote || nextChar === "\\") {
          current += nextChar;
          i += 1;
          continue;
        }
        current += "\\";
        continue;
      }

      if (char === quote) {
        quote = null;
        continue;
      }

      current += char;
      continue;
    }

    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }

    if (/\s/.test(char)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }

    if (char === "\\") {
      const nextChar = line.charAt(i + 1);
      if (!nextChar) {
        current += "\\";
        continue;
      }
      if (
        /\s/.test(nextChar) ||
        nextChar === "\\" ||
        nextChar === "'" ||
        nextChar === '"' ||
        nextChar === "#"
      ) {
        current += nextChar;
        i += 1;
        continue;
      }
      // Literal backslashes in paths are kept:
      // cannot blindly convert every `\` to `/`: backslashes would be swallowed, breaking private key/Include paths.
      // Only the truly used conversion separator / quote times are interpreted here; all other cases keep the literal backslash.
      current += "\\";
      continue;
    }

    current += char;
  }

  if (current.length > 0) {
    tokens.push(current);
  }

  return tokens;
}

function hasGlobPattern(value: string): boolean {
  // A literal `\` does not mean Include is a glob.
  // Here we only recognize the real glob characters in SSH Include: `* ? [ ]`.
  return /[*?[\]]/.test(value);
}

function expandHomeToken(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return trimmed;
  }

  const home = homedir();
  const withHomeVariable = trimmed.replace(/^%d(?=$|[\\/])/, home);
  if (withHomeVariable === "~") {
    return home;
  }
  if (withHomeVariable.startsWith("~/") || withHomeVariable.startsWith("~\\")) {
    return join(home, withHomeVariable.slice(2));
  }
  return withHomeVariable;
}

async function resolveIncludeTargets(includeTokens: string[], baseDir: string): Promise<string[]> {
  const results: string[] = [];
  const visited = new Set<string>();

  for (const token of includeTokens) {
    const expanded = expandHomeToken(token);
    if (!expanded) {
      continue;
    }

    const absolutePattern = isAbsolute(expanded) ? expanded : resolve(baseDir, expanded);

    if (!hasGlobPattern(absolutePattern)) {
      if (existsSync(absolutePattern) && !visited.has(absolutePattern)) {
        visited.add(absolutePattern);
        results.push(absolutePattern);
      }
      continue;
    }

    try {
      for await (const match of glob(absolutePattern)) {
        const resolvedMatch = resolve(match);
        if (visited.has(resolvedMatch)) {
          continue;
        }
        visited.add(resolvedMatch);
        results.push(resolvedMatch);
      }
    } catch {
      // When Include fails to parse, the collected entries are empty, preventing one bad configuration from blocking the overall load.
    }
  }

  return results;
}

async function parseConfigBlocks(
  configPath: string,
  visited: Set<string>,
  depth: number,
): Promise<ParsedBlock[]> {
  const normalizedPath = resolve(configPath);
  if (visited.has(normalizedPath) || depth > MAX_INCLUDE_DEPTH) {
    return [];
  }
  visited.add(normalizedPath);

  let content = "";
  try {
    content = await readFile(normalizedPath, "utf8");
  } catch {
    return [];
  }

  const blocks: ParsedBlock[] = [];
  let currentBlock: ParsedBlock = {
    patterns: ["*"],
    directives: [],
    source: normalizedPath,
    fromHostDirective: false,
  };
  blocks.push(currentBlock);

  const lines = content.split(/\r?\n/);
  for (const line of lines) {
    const stripped = stripInlineComment(line).trim();
    if (!stripped) {
      continue;
    }

    const tokens = splitSshTokens(stripped);
    if (tokens.length === 0) {
      continue;
    }

    const rawKey = tokens[0];
    if (!rawKey) {
      continue;
    }
    const key = rawKey.toLowerCase();
    if (key === "include") {
      const includeTokens = tokens.slice(1);
      const includePaths = await resolveIncludeTargets(includeTokens, dirname(normalizedPath));
      for (const includePath of includePaths) {
        const includeBlocks = await parseConfigBlocks(includePath, visited, depth + 1);
        blocks.push(...includeBlocks);
      }
      continue;
    }

    if (key === "host") {
      currentBlock = {
        patterns: tokens.slice(1),
        directives: [],
        source: normalizedPath,
        fromHostDirective: true,
      };
      blocks.push(currentBlock);
      continue;
    }

    if (tokens.length < 2) {
      continue;
    }

    currentBlock.directives.push({
      key,
      value: tokens.slice(1).join(" "),
    });
  }

  return blocks;
}

function buildAliasMetas(blocks: ParsedBlock[]): AliasMeta[] {
  const aliases: AliasMeta[] = [];
  const seenAliases = new Set<string>();

  for (const block of blocks) {
    if (!block.fromHostDirective || block.patterns.length !== 1) {
      continue;
    }

    const alias = block.patterns[0]?.trim();
    if (!alias || !isConnectableAliasPattern(alias) || seenAliases.has(alias)) {
      continue;
    }

    seenAliases.add(alias);
    aliases.push({
      alias,
      source: block.source,
    });

    if (aliases.length >= MAX_ALIAS_COUNT) {
      break;
    }
  }

  return aliases;
}

function matchHostPattern(pattern: string, alias: string): boolean {
  if (pattern === "*") {
    return true;
  }

  if (!/[*?]/.test(pattern)) {
    return pattern === alias;
  }

  const regexBody = Array.from(pattern, (char) => {
    if (char === "*") {
      return ".*";
    }
    if (char === "?") {
      return ".";
    }
    // Teleport produces SSH globs like `Host *.teleport-*.example.com`.
    // Special characters (including `*`) must be escaped first; otherwise patterns like `^*...` become invalid regular expressions and alias matching fails entirely.
    return char.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  }).join("");
  const regex = new RegExp(`^${regexBody}$`);
  return regex.test(alias);
}

function blockMatchesAlias(patterns: string[], alias: string): boolean {
  let matchedPositive = false;

  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim();
    if (!pattern) {
      continue;
    }

    if (pattern.startsWith("!")) {
      const negatePattern = pattern.slice(1);
      if (negatePattern && matchHostPattern(negatePattern, alias)) {
        return false;
      }
      continue;
    }

    if (matchHostPattern(pattern, alias)) {
      matchedPositive = true;
    }
  }

  return matchedPositive;
}

function toValidPort(rawPort: string): number | undefined {
  const parsedPort = Number.parseInt(rawPort, 10);
  if (!Number.isInteger(parsedPort) || parsedPort <= 0 || parsedPort > 65_535) {
    return undefined;
  }
  return parsedPort;
}

function normalizeIdentityPath(rawValue: string): string | undefined {
  const expanded = expandHomeToken(rawValue).trim();
  return expanded.length > 0 ? expanded : undefined;
}

function buildFallbackOptions(
  blocks: ParsedBlock[],
  aliasMetas: AliasMeta[],
): SSHConfigAliasOption[] {
  return aliasMetas.map((meta) => {
    let host: string | undefined;
    let port: number | undefined;
    let username: string | undefined;
    let privateKeyPath: string | undefined;
    let proxyJump: string | undefined;

    for (const block of blocks) {
      if (!blockMatchesAlias(block.patterns, meta.alias)) {
        continue;
      }

      for (const directive of block.directives) {
        switch (directive.key) {
          case "hostname":
            if (!host) {
              const normalizedHost = directive.value.trim();
              host = normalizedHost.length > 0 ? normalizedHost : undefined;
            }
            break;
          case "port":
            if (port == null) {
              port = toValidPort(directive.value.trim());
            }
            break;
          case "user":
            if (!username) {
              const normalizedUser = directive.value.trim();
              username = normalizedUser.length > 0 ? normalizedUser : undefined;
            }
            break;
          case "identityfile":
            if (!privateKeyPath) {
              privateKeyPath = normalizeIdentityPath(directive.value);
            }
            break;
          case "proxyjump":
            // First value wins, as in OpenSSH; "none" disables a jump set by a broader block.
            if (proxyJump === undefined) {
              proxyJump = directive.value.trim();
            }
            break;
          default:
            break;
        }
      }
    }

    return {
      alias: meta.alias,
      host: host ?? meta.alias,
      port,
      username,
      privateKeyPath,
      ...(proxyJump && proxyJump.toLowerCase() !== "none" ? { proxyJump } : {}),
      source: meta.source,
    };
  });
}

function findExecutableFromPath(binaryName: string): string | null {
  const rawPath = process.env["PATH"];
  if (!rawPath) {
    return null;
  }

  for (const entry of rawPath.split(delimiter)) {
    const trimmed = entry.trim();
    if (!trimmed) {
      continue;
    }
    const fullPath = join(trimmed, binaryName);
    if (existsSync(fullPath)) {
      return fullPath;
    }
  }

  return null;
}

function resolveSshExecutablePath(): string | null {
  return findExecutableFromPath("ssh");
}

async function runSshConfigQuery(params: {
  sshExecutablePath: string;
  configPath: string;
  alias: string;
}): Promise<string | null> {
  const { sshExecutablePath, configPath, alias } = params;
  return await new Promise((resolvePromise) => {
    let finished = false;
    let stdout = "";

    const child = spawn(sshExecutablePath, ["-G", "-F", configPath, "-o", "BatchMode=yes", alias], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      env: {
        ...process.env,
        SSH_ASKPASS_REQUIRE: "never",
        SSH_ASKPASS: "",
        DISPLAY: "",
      },
    });

    const timeoutId = setTimeout(() => {
      if (finished) {
        return;
      }
      finished = true;
      child.kill();
      resolvePromise(null);
    }, SSH_G_TIMEOUT_MS);

    child.stdout.on("data", (chunk: Buffer | string) => {
      if (finished) {
        return;
      }
      stdout += chunk.toString();
      if (stdout.length > 128_000) {
        stdout = stdout.slice(0, 128_000);
      }
    });

    child.on("error", () => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timeoutId);
      resolvePromise(null);
    });

    child.on("close", (code) => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timeoutId);
      resolvePromise(code === 0 ? stdout : null);
    });
  });
}

function parseSshGOutput(output: string): Omit<SSHConfigAliasOption, "alias"> {
  let host: string | undefined;
  let port: number | undefined;
  let username: string | undefined;

  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    const match = /^(\S+)\s+(.*)$/.exec(trimmed);
    if (!match) {
      continue;
    }

    const rawKey = match[1];
    const rawValue = match[2];
    if (!rawKey || rawValue == null) {
      continue;
    }
    const key = rawKey.toLowerCase();
    const value = rawValue.trim();
    switch (key) {
      case "hostname":
        if (!host && value.length > 0) {
          host = value;
        }
        break;
      case "port":
        if (port == null) {
          port = toValidPort(value);
        }
        break;
      case "user":
        if (!username && value.length > 0) {
          username = value;
        }
        break;
      default:
        break;
    }
  }

  return {
    host,
    port,
    username,
  };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }

  const safeConcurrency = Math.max(1, Math.min(concurrency, items.length));
  const results = Array.from({ length: items.length }) as R[];
  const entries = items.map((item, index) => ({ item, index }));
  let cursor = 0;

  async function worker(): Promise<void> {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= entries.length) {
        return;
      }
      const entry = entries[index];
      if (!entry) {
        continue;
      }
      results[entry.index] = await mapper(entry.item, entry.index);
    }
  }

  await Promise.all(
    Array.from({ length: safeConcurrency }, async () => {
      await worker();
    }),
  );

  return results;
}

export async function listSSHConfigAliasesFromLocalConfig(): Promise<SSHConfigAliasOption[]> {
  const now = Date.now();
  if (aliasCache && aliasCache.expiresAt > now) {
    return cloneAliasOptions(aliasCache.options);
  }

  const rootConfigPath = join(homedir(), ".ssh", "config");
  if (!existsSync(rootConfigPath)) {
    aliasCache = {
      expiresAt: now + CACHE_TTL_MS,
      options: [],
    };
    return [];
  }

  const blocks = await parseConfigBlocks(rootConfigPath, new Set<string>(), 0);
  const aliasMetas = buildAliasMetas(blocks);
  if (aliasMetas.length === 0) {
    aliasCache = {
      expiresAt: now + CACHE_TTL_MS,
      options: [],
    };
    return [];
  }

  const fallbackOptions = buildFallbackOptions(blocks, aliasMetas);
  const fallbackByAlias = new Map(fallbackOptions.map((option) => [option.alias, option] as const));

  const sshExecutablePath = resolveSshExecutablePath();
  const options =
    sshExecutablePath == null
      ? fallbackOptions
      : await mapWithConcurrency(aliasMetas, SSH_G_CONCURRENCY, async (meta) => {
          const fallbackOption = fallbackByAlias.get(meta.alias) ?? {
            alias: meta.alias,
            host: meta.alias,
            source: meta.source,
          };
          const sshOutput = await runSshConfigQuery({
            sshExecutablePath,
            configPath: rootConfigPath,
            alias: meta.alias,
          });
          if (!sshOutput) {
            return fallbackOption;
          }

          const parsed = parseSshGOutput(sshOutput);
          return {
            alias: meta.alias,
            host: parsed.host ?? fallbackOption.host ?? meta.alias,
            port: parsed.port ?? fallbackOption.port,
            username: parsed.username ?? fallbackOption.username,
            // Use parsed privateKeyPath from SSH config rather than default ssh -G output to prevent mistaking password auth for key auth.
            privateKeyPath: fallbackOption.privateKeyPath,
            ...(fallbackOption.proxyJump ? { proxyJump: fallbackOption.proxyJump } : {}),
            source: meta.source,
          } satisfies SSHConfigAliasOption;
        });

  aliasCache = {
    expiresAt: now + CACHE_TTL_MS,
    options,
  };
  return cloneAliasOptions(options);
}
