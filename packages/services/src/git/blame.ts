// Parses `git blame --porcelain` (specs/review-and-diff.md). Pure; the Host runs the command.
import type { GitBlameLine } from "@orvlet/shared";

const UNCOMMITTED_SHA = /^0{40}$|^0{64}$/;
const HEADER = /^([0-9a-f]{40}|[0-9a-f]{64}) (\d+) (\d+)(?: (\d+))?$/;

interface CommitInfo {
  author: string;
  authorTime: number;
  summary: string;
}

export function parseGitBlamePorcelain(stdout: string): GitBlameLine[] {
  const commits = new Map<string, CommitInfo>();
  const result: GitBlameLine[] = [];
  let currentSha: string | null = null;
  let currentLine = 0;
  for (const line of stdout.split("\n")) {
    const header = HEADER.exec(line);
    if (header) {
      currentSha = header[1]!;
      currentLine = Number(header[3]);
      if (!commits.has(currentSha)) {
        commits.set(currentSha, { author: "", authorTime: 0, summary: "" });
      }
      continue;
    }
    if (!currentSha) {
      continue;
    }
    const info = commits.get(currentSha)!;
    if (line.startsWith("\t")) {
      const isUncommitted = UNCOMMITTED_SHA.test(currentSha);
      result.push({
        line: currentLine,
        commit: currentSha,
        author: isUncommitted ? "" : info.author,
        authorTime: info.authorTime,
        summary: isUncommitted ? "" : info.summary,
        isUncommitted,
      });
      currentSha = null;
      continue;
    }
    if (line.startsWith("author ")) info.author = line.slice("author ".length);
    else if (line.startsWith("author-time ")) info.authorTime = Number(line.slice("author-time ".length)) || 0;
    else if (line.startsWith("summary ")) info.summary = line.slice("summary ".length);
  }
  return result;
}
