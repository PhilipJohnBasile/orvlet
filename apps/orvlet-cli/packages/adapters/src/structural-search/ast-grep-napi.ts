// Structural search engine backed by @ast-grep/napi (specs/patch-and-structural-edit-tools.md).
// Loaded lazily: when the native addon cannot be loaded on this host, the loader returns undefined
// and the agent registers no structural tools.

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { StructuralLanguage, StructuralMatch, StructuralSearchPort } from "@orvlet/contracts";

/** Directory of an @ast-grep/napi package the Local Host ships (set by the Host, like node-pty). */
export const AST_GREP_NAPI_PATH_ENV = "ORVLET_AST_GREP_NAPI_PATH";

interface NapiPos {
  line: number;
  column: number;
  index: number;
}
interface NapiNode {
  range(): { start: NapiPos; end: NapiPos };
  text(): string;
  getMatch(name: string): NapiNode | null;
  getMultipleMatches(name: string): NapiNode[];
}
interface NapiModule {
  parse(lang: string, source: string): { root(): NapiNode & { findAll(pattern: string): NapiNode[] } };
}

const NAPI_LANGUAGE: Readonly<Record<StructuralLanguage, string>> = {
  typescript: "TypeScript",
  tsx: "Tsx",
  javascript: "JavaScript",
  html: "Html",
  css: "Css",
};

const META_VARIABLE = /\$\$\$([A-Z_][A-Z0-9_]*)|\$([A-Z_][A-Z0-9_]*)/gu;

/** Names of `$NAME` and `$$$NAME` meta-variables in a pattern, with whether they match several nodes. */
export function patternMetaVariables(pattern: string): Map<string, boolean> {
  const names = new Map<string, boolean>();
  for (const match of pattern.matchAll(META_VARIABLE)) {
    const multiple = match[1] !== undefined;
    const name = match[1] ?? match[2]!;
    if (name === "_") continue;
    names.set(name, multiple || names.get(name) === true);
  }
  return names;
}

export function createAstGrepStructuralSearch(napi: NapiModule): StructuralSearchPort {
  return {
    engine: "ast-grep (@ast-grep/napi)",
    findMatches({ language, source, pattern }) {
      const root = napi.parse(NAPI_LANGUAGE[language], source).root();
      const nodes = root.findAll(pattern);
      const variables = patternMetaVariables(pattern);
      return nodes.map((node): StructuralMatch => {
        const range = node.range();
        const metaVariables: Record<string, string> = {};
        for (const [name, multiple] of variables) {
          if (multiple) {
            const matched = node.getMultipleMatches(name);
            if (matched.length === 0) {
              metaVariables[name] = "";
              continue;
            }
            const first = matched[0]!.range().start.index;
            const last = matched.at(-1)!.range().end.index;
            metaVariables[name] = source.slice(first, last);
          } else {
            const matched = node.getMatch(name);
            if (matched) metaVariables[name] = matched.text();
          }
        }
        return {
          // napi positions are UTF-16 offsets into the JavaScript string (checked in the tests).
          startIndex: range.start.index,
          endIndex: range.end.index,
          startLine: range.start.line + 1,
          startColumn: range.start.column + 1,
          endLine: range.end.line + 1,
          text: node.text(),
          metaVariables,
        };
      });
    },
  };
}

let cached: Promise<StructuralSearchPort | undefined> | undefined;

/**
 * Loads the engine once per process: the Host-provided package first, then normal resolution.
 * Resolves undefined (never rejects) when the package or its native addon is unavailable.
 */
export function loadAstGrepStructuralSearch(env: NodeJS.ProcessEnv = process.env): Promise<StructuralSearchPort | undefined> {
  cached ??= importNapi(env);
  return cached;
}

async function importNapi(env: NodeJS.ProcessEnv): Promise<StructuralSearchPort | undefined> {
  const hostPath = env[AST_GREP_NAPI_PATH_ENV]?.trim();
  const candidates = hostPath ? [pathToFileURL(join(hostPath, "index.js")).href, "@ast-grep/napi"] : ["@ast-grep/napi"];
  for (const specifier of candidates) {
    try {
      const loaded = (await import(specifier)) as Partial<NapiModule> & { default?: Partial<NapiModule> };
      const module = typeof loaded.parse === "function" ? loaded : loaded.default;
      if (module && typeof module.parse === "function") {
        return createAstGrepStructuralSearch(module as NapiModule);
      }
    } catch {
      // Try the next location; no prebuild for this host means no structural tools.
    }
  }
  return undefined;
}
