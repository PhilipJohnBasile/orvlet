// Flags tests and the implementation they cover when one turn's file summary holds both
// (specs/test-independence-mutation.md). Browser-safe twin of the Host's detectSelfWrittenTests: it reads
// only the recorded hunks of the turn, so imports are matched from added lines.
import type { V4ConversationFileChangesResult } from "@orvlet/shared/orvlet-protocol-v4";

type Item = V4ConversationFileChangesResult["items"][number];

export interface SelfWrittenTestPair {
  test: string;
  source: string;
}

const TEST_SEGMENTS = new Set(["test", "tests", "__tests__"]);

export function isTestFile(file: string): boolean {
  const parts = file.split(/[\\/]/u);
  const name = parts[parts.length - 1] ?? "";
  if (parts.slice(0, -1).some((part) => TEST_SEGMENTS.has(part))) return true;
  return /\.(test|spec)\./u.test(name) || /_test\./u.test(name) || name.startsWith("test_");
}

function baseName(file: string): string {
  const name = file.split(/[\\/]/u).pop() ?? file;
  return name.replace(/\.[^.]+$/u, "").replace(/\.(test|spec)$/u, "").replace(/_test$/u, "").replace(/^test_/u, "");
}

function addedText(item: Item): string {
  return item.patches
    .flatMap((patch) => patch.lines)
    .filter((line) => line.startsWith("+"))
    .map((line) => line.slice(1))
    .join("\n");
}

function normalize(file: string): string {
  const parts: string[] = [];
  for (const part of file.replaceAll("\\", "/").split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/");
}

function importedStems(testPath: string, content: string): string[] {
  const dir = testPath.replaceAll("\\", "/").split("/").slice(0, -1).join("/");
  const stems: string[] = [];
  for (const match of content.matchAll(/(?:from\s+|require\(\s*|import\(\s*|import\s+)["'](\.[^"']*)["']/gu)) {
    stems.push(normalize(`${dir}/${match[1]}`).replace(/\.[cm]?[jt]sx?$/u, ""));
  }
  return stems;
}

export function findSelfWrittenTests(items: readonly Item[]): SelfWrittenTestPair[] {
  const files = items.filter((item) => item.additions > 0 && item.origin !== "shell");
  const tests = files.filter((item) => isTestFile(item.path));
  const sources = files.filter((item) => !isTestFile(item.path));
  const pairs: SelfWrittenTestPair[] = [];
  for (const test of tests) {
    const imports = importedStems(test.path, addedText(test));
    for (const source of sources) {
      const stem = normalize(source.path).replace(/\.[^./]+$/u, "");
      if (imports.includes(stem) || baseName(test.path) === baseName(source.path)) {
        pairs.push({ test: test.path, source: source.path });
      }
    }
  }
  return pairs;
}
