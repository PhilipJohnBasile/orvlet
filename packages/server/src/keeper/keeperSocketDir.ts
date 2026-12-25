// The short private folder of a keeper socket whose home path is too long for a unix socket path
// (specs/ssh-remote-workspaces.md, "Keeping tasks running while disconnected"). The folder may sit in a world-writable
// place (/tmp), so it is only used when it is a real directory (not a link) owned by this user and closed to everyone else.
import { chmod, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";

export async function ensureKeeperSocketDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("The keeper socket folder is not a plain folder.");
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error("The keeper socket folder belongs to another user.");
  await chmod(path, 0o700);
  const after = await lstat(path);
  if ((after.mode & 0o077) !== 0) throw new Error("The keeper socket folder is not private.");
}

function isLive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(path);
    const done = (live: boolean) => { probe.destroy(); resolve(live); };
    probe.once("connect", () => done(true));
    probe.once("error", () => done(false));
    setTimeout(() => done(false), 1000).unref();
  });
}

/** Removes sockets in the short folder that no keeper answers on (a killed keeper leaves its file); never the one named `keep`. */
export async function pruneStaleKeeperSockets(dir: string, keep: string): Promise<number> {
  let removed = 0;
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const path = join(dir, name);
    if (!name.endsWith(".sock") || path === keep) continue;
    if (!(await isLive(path))) {
      await rm(path, { force: true });
      removed += 1;
    }
  }
  return removed;
}
