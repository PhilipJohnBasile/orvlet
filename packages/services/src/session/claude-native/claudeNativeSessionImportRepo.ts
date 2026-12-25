import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, normalize, resolve } from "node:path";
import type { OrvletImportableSessionCandidate } from "@orvlet/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { getDataBaseDir } from "#src/paths.js";
import {
  extractClaudeNativeSessionHeadInfo,
  hasClaudeNativeSidechainMarker,
} from "#src/session/claude-native/claudeNativeSessionHeadParser.js";
import { readJsonLinesFileHead } from "#src/session/claude-native/sessionHistoryJsonl.js";

const logger = createServiceLogger("claude-native-import");
const CLAUDE_NATIVE_IGNORED_TRANSCRIPT_DIR_NAMES = new Set(["subagents", "worktree", "worktrees"]);

function normalizePathForComparison(path: string): string {
  return normalize(resolve(path));
}

function isClaudeWorktreeWorkspacePath(path: string): boolean {
  const normalizedSegments = normalize(resolve(path))
    .replaceAll("\\", "/")
    .split("/")
    .map((segment) => segment.toLowerCase());

  return normalizedSegments.some(
    (segment, index) =>
      segment === ".claude" &&
      (normalizedSegments[index + 1] === "worktree" ||
        normalizedSegments[index + 1] === "worktrees"),
  );
}

function shouldIgnoreClaudeNativeTranscriptDir(name: string): boolean {
  return CLAUDE_NATIVE_IGNORED_TRANSCRIPT_DIR_NAMES.has(name.toLowerCase());
}

class ClaudeNativeSessionImportRepo {
  private getNativeProjectsRoots(): string[] {
    const homes = new Set<string>();
    homes.add(homedir());

    const envHome = process.env.HOME?.trim();
    if (envHome) {
      homes.add(envHome);
    }

    const dataBaseDir = getDataBaseDir();
    if (dataBaseDir) {
      homes.add(dataBaseDir);
    }

    // Key business logic: scan Claude Code's original history directory ~/.claude/projects, not orvlet's own data directory.
    // When ORVLET_DATA_BASE_DIR points elsewhere, .orvlet and .claude usually live under the real user's HOME.
    return [...homes].map((homePath) => join(homePath, ".claude", "projects"));
  }

  private async findSessionFile(rootDir: string, sessionId: string): Promise<string | null> {
    try {
      const entries = await readdir(rootDir, { withFileTypes: true });
      for (const entry of entries) {
        const entryPath = join(rootDir, entry.name);
        if (entry.isDirectory()) {
          if (shouldIgnoreClaudeNativeTranscriptDir(entry.name)) {
            continue;
          }
          const nestedMatch = await this.findSessionFile(entryPath, sessionId);
          if (nestedMatch) {
            return nestedMatch;
          }
          continue;
        }
        if (entry.isFile() && entry.name === `${sessionId}.jsonl`) {
          return entryPath;
        }
      }
    } catch {
      return null;
    }

    return null;
  }

  private async collectJsonlFiles(rootDir: string): Promise<string[]> {
    try {
      const entries = await readdir(rootDir, { withFileTypes: true });
      const files: string[] = [];

      for (const entry of entries) {
        const entryPath = join(rootDir, entry.name);
        if (entry.isDirectory()) {
          if (shouldIgnoreClaudeNativeTranscriptDir(entry.name)) {
            continue;
          }
          files.push(...(await this.collectJsonlFiles(entryPath)));
          continue;
        }
        if (entry.isFile() && entry.name.endsWith(".jsonl")) {
          files.push(entryPath);
        }
      }

      return files;
    } catch {
      return [];
    }
  }

  async scanImportableSessions(params: {
    workspacePath?: string;
    modifiedSince?: number;
    limit?: number;
  }): Promise<OrvletImportableSessionCandidate[]> {
    const workspaceKey = params.workspacePath
      ? normalizePathForComparison(params.workspacePath)
      : null;
    const sessionFiles = [
      ...new Set(
        (
          await Promise.all(
            this.getNativeProjectsRoots().map((rootDir) => this.collectJsonlFiles(rootDir)),
          )
        ).flat(),
      ),
    ];
    const candidates: OrvletImportableSessionCandidate[] = [];

    for (const filePath of sessionFiles) {
      let fileStat;
      try {
        fileStat = await stat(filePath);
      } catch {
        continue;
      }

      const updatedAt = Math.trunc(fileStat.mtimeMs);
      if (params.modifiedSince && updatedAt < params.modifiedSince) {
        continue;
      }

      try {
        const headRecords = await readJsonLinesFileHead(filePath, 16);
        if (hasClaudeNativeSidechainMarker(headRecords)) {
          continue;
        }
        const headInfo = extractClaudeNativeSessionHeadInfo(headRecords);
        if (!headInfo.workspacePath) {
          continue;
        }
        // Claude The temporary execution is placed ~/.claude/worktrees and down.
        // Guided data imports should only show real users workspace, Avoid these short life cycles worktree The project is migratory.
        if (isClaudeWorktreeWorkspacePath(headInfo.workspacePath)) {
          continue;
        }
        if (
          workspaceKey !== null &&
          normalizePathForComparison(headInfo.workspacePath) !== workspaceKey
        ) {
          continue;
        }

        candidates.push({
          provider: "claude",
          sessionId: basename(filePath, ".jsonl"),
          workspacePath: headInfo.workspacePath,
          sourcePath: filePath,
          updatedAt,
          ...(headInfo.createdAt ? { createdAt: headInfo.createdAt } : {}),
          ...(headInfo.previewTitle ? { previewTitle: headInfo.previewTitle } : {}),
        });
      } catch (error) {
        logger.warn(undefined, `scanning Claude originally session failed path=${filePath}`, error);
      }
    }

    candidates.sort((left, right) => right.updatedAt - left.updatedAt);
    const limited =
      typeof params.limit === "number" && params.limit > 0
        ? candidates.slice(0, params.limit)
        : candidates;

    logger.info(
      undefined,
      `Claude originally session Scanning is completed workspaceFilter=${params.workspacePath ?? "all"} fileCount=${sessionFiles.length} candidateCount=${limited.length}`,
    );

    return limited;
  }

  async findImportableSession(params: {
    workspacePath?: string;
    sessionId: string;
  }): Promise<OrvletImportableSessionCandidate | null> {
    const workspaceKey = params.workspacePath
      ? normalizePathForComparison(params.workspacePath)
      : null;

    for (const nativeProjectsRoot of this.getNativeProjectsRoots()) {
      const filePath = await this.findSessionFile(nativeProjectsRoot, params.sessionId);
      if (!filePath) {
        continue;
      }

      try {
        const fileStat = await stat(filePath);
        const headRecords = await readJsonLinesFileHead(filePath, 16);
        if (hasClaudeNativeSidechainMarker(headRecords)) {
          return null;
        }
        const headInfo = extractClaudeNativeSessionHeadInfo(headRecords);
        if (!headInfo.workspacePath) {
          continue;
        }
        // Directly to sessionId The imports must also be re-use to scan the boundaries, to prevent UI Filter can still be imported temporary worktree.
        if (isClaudeWorktreeWorkspacePath(headInfo.workspacePath)) {
          return null;
        }
        if (
          workspaceKey !== null &&
          normalizePathForComparison(headInfo.workspacePath) !== workspaceKey
        ) {
          continue;
        }

        return {
          provider: "claude",
          sessionId: params.sessionId,
          workspacePath: headInfo.workspacePath,
          sourcePath: filePath,
          updatedAt: Math.trunc(fileStat.mtimeMs),
          ...(headInfo.createdAt ? { createdAt: headInfo.createdAt } : {}),
          ...(headInfo.previewTitle ? { previewTitle: headInfo.previewTitle } : {}),
        };
      } catch (error) {
        logger.warn(
          undefined,
          `Find out Claude originally session failed sessionId=${params.sessionId}`,
          error,
        );
      }
    }

    return null;
  }
}

export const claudeNativeSessionImportRepo = new ClaudeNativeSessionImportRepo();
