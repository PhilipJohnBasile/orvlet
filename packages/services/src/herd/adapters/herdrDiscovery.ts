// Finds the user's herdr sockets (specs/herdr-integration.md, "Discovery"). Never runs herdr, never
// starts or installs anything and never uses the network: it only inspects paths.
import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  herdrConfigDir,
  herdrSocketCandidates,
} from "@orvlet/shared/herdr-protocol";

import type { HerdrSocketCandidate, HerdrSocketCheck } from "../app/ports.js";

/** A usable herdr socket is a Unix socket (not a symlink) owned by the current user. */
export async function checkHerdrSocket(
  path: string,
  uid: number | undefined = process.getuid?.(),
): Promise<HerdrSocketCheck> {
  let info;
  try {
    info = await lstat(path);
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (info.isSymbolicLink()) return { ok: false, reason: "symlink" };
  if (!info.isSocket()) return { ok: false, reason: "not-a-socket" };
  if (uid !== undefined && info.uid !== uid)
    return { ok: false, reason: "foreign-owner" };
  // No symlinked folder on the way either: the resolved path must be the path itself.
  const resolved = await realpath(path).catch(() => null);
  if (resolved !== path) return { ok: false, reason: "symlink" };
  return { ok: true };
}

/** Candidate sockets in resolution order, followed by every named session. */
export async function listHerdrSocketCandidates(input: {
  env: NodeJS.ProcessEnv;
  home: string;
}): Promise<HerdrSocketCandidate[]> {
  const ordered = herdrSocketCandidates(input);
  const base = herdrConfigDir(input.env, input.home);
  const named = await readdir(join(base, "sessions")).catch(
    () => [] as string[],
  );
  const sessions = named
    .filter((name) => /^[A-Za-z0-9._-]{1,64}$/u.test(name))
    .sort()
    .map((name) => ({
      session: name,
      path: join(base, "sessions", name, "herdr.sock"),
    }));
  const labelled = ordered.map((path) => ({
    session:
      path === input.env.HERDR_SOCKET_PATH?.trim()
        ? "HERDR_SOCKET_PATH"
        : path === join(base, "herdr.sock")
          ? "default"
          : (sessions.find((entry) => entry.path === path)?.session ?? path),
    path,
  }));
  const seen = new Set<string>();
  return [...labelled, ...sessions].filter(
    (entry) =>
      !isOrvletHerdrReportSocket(entry.path) && !seen.has(entry.path) && Boolean(seen.add(entry.path)),
  );
}

/**
 * Orvlet's own report-only herdr-compatible socket (`<Orvlet data>/herd/herdr-<pid>.sock`, specs/herd.md)
 * is what HERDR_SOCKET_PATH names inside an Orvlet terminal; it is not a herdr server and is never listed.
 */
export function isOrvletHerdrReportSocket(path: string): boolean {
  return /(?:^|\/)herd\/herdr-\d+\.sock$/u.test(path);
}
