import { isAbsolute } from "node:path";

/**
 * Pure part of the MCP bundle open-file flow (specs/mcp-bundles.md): which paths count as bundles
 * and the bounded queue Main keeps until a window takes them.
 */

const MAX_PENDING = 20;

export function isMcpBundleFilePath(value: string): boolean {
  return isAbsolute(value) && /\.(?:mcpb|dxt)$/iu.test(value);
}

export function extractMcpBundlePathsFromArgv(argv: readonly string[]): string[] {
  return argv.filter((arg) => !arg.startsWith("-") && isMcpBundleFilePath(arg));
}

export interface McpBundleOpenFileQueue {
  enqueue(paths: readonly string[]): void;
  take(): string[];
}

export function createMcpBundleOpenFileQueue(notify: () => void): McpBundleOpenFileQueue {
  let pending: string[] = [];
  return {
    enqueue(paths) {
      const accepted = paths.filter(isMcpBundleFilePath);
      if (accepted.length === 0) return;
      pending = [...new Set([...pending, ...accepted])].slice(-MAX_PENDING);
      notify();
    },
    take() {
      const taken = pending;
      pending = [];
      return taken;
    },
  };
}
