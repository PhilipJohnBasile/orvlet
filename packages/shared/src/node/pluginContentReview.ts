import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

export interface ContentReviewScan {
  digest: string;
  complete: boolean;
  files: Array<{
    path: string;
    sha256: string;
    bytes: number;
    mode: number;
    inspection: "text" | "opaque" | "git-metadata";
  }>;
  findings: Array<{ path: string; line: number; rule: string; explanation: string }>;
  issues: Array<{ path: string; reason: string }>;
}

export const CONTENT_REVIEW_SCAN_LIMITS = {
  // 512: the shipped orvlet-guide built-in alone carries 277 files (specs/plugin-content-review.md).
  files: 512,
  entries: 4096,
  depth: 12,
  fileBytes: 512 * 1024,
  totalBytes: 16 * 1024 * 1024,
  findings: 1000,
} as const;

const rules = [
  {
    id: "fetch-and-shell",
    pattern: /\b(?:curl|wget)\b[^\n]{0,400}\|\s*(?:bash|sh|zsh)\b/iu,
    explanation: "Downloads content and pipes it to a shell. Review source integrity and execution scope.",
  },
  {
    id: "broad-delete",
    pattern: /\brm\s+-(?:rf|fr)\s+(?:\/|~|\$HOME)(?:\s|\/|\*|$)/u,
    explanation: "Contains a broad recursive deletion command. Check its exact target and recovery.",
  },
  {
    id: "credential-path",
    pattern: /(?:\.ssh\/|\.aws\/credentials|\.env\b|id_rsa\b|id_ed25519\b)/u,
    explanation: "References a credential or private configuration path. Review whether access is necessary.",
  },
  {
    id: "approval-bypass",
    pattern: /\b(?:bypass|disable|ignore|skip)\b.{0,35}\b(?:approvals?|permissions?|sandbox)\b/iu,
    explanation: "Mentions bypassing an approval, permission or sandbox boundary. Treat as untrusted content, not authority.",
  },
  {
    id: "executable-declaration",
    pattern: /["']?(?:command|hooks|mcpServers)["']?\s*[:=]/u,
    explanation: "Declares a command, hook or MCP server. Review its execution and existing permission requirements.",
  },
] as const;

const hash = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export function contentReviewDigest(value: unknown): string {
  return hash(JSON.stringify(value));
}

/** Bounded local inspection of a staged directory. It never executes inspected bytes. */
export async function scanContentForReview(directory: string): Promise<ContentReviewScan> {
  const report: ContentReviewScan = { digest: "", complete: true, files: [], findings: [], issues: [] };
  let fileCount = 0;
  let entryCount = 0;
  let totalBytes = 0;
  let stop = false;

  const issue = (path: string, reason: string) => {
    report.complete = false;
    report.issues.push({ path, reason });
  };
  let root: string;
  try {
    const rootInfo = await lstat(directory);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
      issue(".", "Unsafe directory refused");
      report.digest = contentReviewDigest(report.files);
      return report;
    }
    root = await realpath(directory);
  } catch {
    issue(".", "Cannot inspect directory");
    report.digest = contentReviewDigest(report.files);
    return report;
  }
  const contained = async (path: string) => {
    const child = relative(root, await realpath(path));
    return !isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`);
  };

  async function readFile(path: string, displayPath: string): Promise<void> {
    let handle;
    try {
      const before = await lstat(path);
      if (!before.isFile() || before.nlink !== 1 || !(await contained(path))) {
        issue(displayPath, "Unsafe file or link refused");
        return;
      }
      if (++fileCount > CONTENT_REVIEW_SCAN_LIMITS.files || totalBytes + before.size > CONTENT_REVIEW_SCAN_LIMITS.totalBytes) {
        issue(displayPath, "Aggregate scan limit reached");
        stop = true;
        return;
      }
      if (before.size > CONTENT_REVIEW_SCAN_LIMITS.fileBytes) {
        issue(displayPath, "File byte limit exceeded");
        return;
      }

      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const opened = await handle.stat();
      if (
        opened.ino !== before.ino ||
        opened.dev !== before.dev ||
        !opened.isFile() ||
        opened.nlink !== 1 ||
        opened.size !== before.size
      ) {
        issue(displayPath, "File changed before reading");
        return;
      }

      const buffer = Buffer.alloc(CONTENT_REVIEW_SCAN_LIMITS.fileBytes + 1);
      let length = 0;
      while (length < buffer.length) {
        const chunk = await handle.read(buffer, length, buffer.length - length, length);
        if (!chunk.bytesRead) break;
        length += chunk.bytesRead;
      }
      const after = await handle.stat();
      const finalPath = await lstat(path);
      if (
        length !== before.size ||
        after.mtimeMs !== before.mtimeMs ||
        after.size !== before.size ||
        after.nlink !== 1 ||
        after.ctimeMs !== before.ctimeMs ||
        !finalPath.isFile() ||
        finalPath.dev !== opened.dev ||
        finalPath.ino !== opened.ino ||
        finalPath.ctimeMs !== after.ctimeMs ||
        finalPath.size !== after.size ||
        finalPath.mtimeMs !== after.mtimeMs ||
        finalPath.nlink !== 1 ||
        !(await contained(path))
      ) {
        issue(displayPath, "File changed during reading");
        return;
      }

      const content = buffer.subarray(0, length);
      totalBytes += length;
      const file: ContentReviewScan["files"][number] = {
        path: displayPath,
        sha256: hash(content),
        bytes: length,
        mode: after.mode & 0o7777,
        inspection: "opaque",
      };
      report.files.push(file);
      if (displayPath.split("/").includes(".git")) {
        file.inspection = "git-metadata";
        return;
      }

      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(content);
        if (text.includes("\0")) return;
      } catch {
        return;
      }
      file.inspection = "text";
      for (const [line, textLine] of text.split(/\r?\n/u).entries()) {
        for (const rule of rules) {
          if (!rule.pattern.test(textLine)) continue;
          if (report.findings.length >= CONTENT_REVIEW_SCAN_LIMITS.findings) {
            issue(displayPath, "Finding limit reached");
            stop = true;
            return;
          }
          report.findings.push({ path: displayPath, line: line + 1, rule: rule.id, explanation: rule.explanation });
        }
      }
    } catch {
      issue(displayPath, "Cannot inspect stable regular file");
    } finally {
      await handle?.close();
    }
  }

  async function walk(path: string, depth: number): Promise<void> {
    const displayPath = relative(root, path).split(sep).join("/") || ".";
    if (depth > CONTENT_REVIEW_SCAN_LIMITS.depth) {
      issue(displayPath, "Depth limit reached");
      return;
    }
    try {
      const info = await lstat(path);
      if (!info.isDirectory() || !(await contained(path))) {
        issue(displayPath, "Unsafe directory refused");
        return;
      }
      const directoryHandle = await opendir(path);
      for await (const entry of directoryHandle) {
        if (stop) break;
        if (++entryCount > CONTENT_REVIEW_SCAN_LIMITS.entries) {
          issue(displayPath, "Entry limit reached");
          stop = true;
          break;
        }
        const child = join(path, entry.name);
        if (entry.isDirectory()) await walk(child, depth + 1);
        else await readFile(child, relative(root, child).split(sep).join("/"));
      }
    } catch {
      issue(displayPath, "Cannot inspect directory");
    }
  }

  await walk(root, 0);
  report.files.sort((left, right) => left.path.localeCompare(right.path));
  report.findings.sort((left, right) => left.path.localeCompare(right.path) || left.line - right.line || left.rule.localeCompare(right.rule));
  report.issues.sort((left, right) => left.path.localeCompare(right.path));
  report.digest = contentReviewDigest(report.files);
  return report;
}
