import path from "node:path";
import type { OrvletPersistedFileChange } from "@orvlet/shared";

export interface SelfWrittenTestFlag {
  test: string;
  source: string;
  turnIndex: number;
}

const TEST_SEGMENTS = new Set(["test", "tests", "__tests__"]);

export function isTestPath(file: string): boolean {
  const parts = file.split(/[\\/]/);
  const name = parts[parts.length - 1] ?? "";
  if (parts.slice(0, -1).some((part) => TEST_SEGMENTS.has(part))) return true;
  return /\.(test|spec)\./.test(name) || /_test\./.test(name) || name.startsWith("test_");
}

function baseName(file: string): string {
  const name = path.basename(file);
  return name
    .replace(/\.[^.]+$/, "")
    .replace(/\.(test|spec)$/, "")
    .replace(/_test$/, "")
    .replace(/^test_/, "");
}

function importedPaths(testFile: string, content: string): string[] {
  const results: string[] = [];
  const pattern = /(?:from\s+|require\(\s*|import\(\s*|import\s+)["'](\.[^"']*)["']/g;
  for (const match of content.matchAll(pattern)) {
    results.push(path.posix.normalize(path.posix.join(path.posix.dirname(testFile), match[1]!)));
  }
  return results;
}

function matchesImport(source: string, imported: string): boolean {
  const withoutExt = source.replace(/\.[^./]+$/, "");
  return imported === source || imported === withoutExt || imported.replace(/\.[jt]sx?$/, "") === withoutExt;
}

/** Flags tests and the implementation they cover when both were written in the same task. */
export function detectSelfWrittenTests(
  fileChanges: readonly OrvletPersistedFileChange[] | undefined,
): SelfWrittenTestFlag[] {
  const written = new Map<string, { content: string; turnIndex: number }>();
  for (const turn of fileChanges ?? []) {
    for (const snapshot of turn.snapshots) {
      written.set(snapshot.path.replaceAll("\\", "/"), {
        content: snapshot.afterContent,
        turnIndex: turn.turnIndex,
      });
    }
  }
  const tests = [...written.keys()].filter(isTestPath);
  const sources = [...written.keys()].filter((file) => !isTestPath(file));
  const flags: SelfWrittenTestFlag[] = [];
  for (const test of tests) {
    const imports = importedPaths(test, written.get(test)!.content);
    for (const source of sources) {
      if (imports.some((imported) => matchesImport(source, imported)) || baseName(test) === baseName(source)) {
        flags.push({ test, source, turnIndex: written.get(test)!.turnIndex });
      }
    }
  }
  return flags.sort((a, b) => a.test.localeCompare(b.test) || a.source.localeCompare(b.source));
}
