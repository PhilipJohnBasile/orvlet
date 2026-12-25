// The working directory an ACP request names (specs/acp.md): absolute and existing.
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { AcpError, AcpErrorCode } from "./protocol.js";

export async function requireDirectory(path: string): Promise<string> {
  const absolute = resolve(path);
  try {
    if ((await stat(absolute)).isDirectory()) return absolute;
  } catch {
    // Reported below.
  }
  throw new AcpError(
    AcpErrorCode.InvalidParams,
    `The working directory does not exist: ${absolute}`,
  );
}
