// Where `orvlet serve` puts its Unix socket and how it claims the path safely
// (specs/headless-server.md): the folder must be this user's and closed to others, an existing path is
// replaced only when it is a stale socket of this user, and the socket is created with mode 0600
// without changing the process umask.
import { createHash } from "node:crypto";
import { chmod, link, lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { connect, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const MAX_SOCKET_PATH_BYTES = 103;
/** Extra bytes of the staging path `<folder>/.os-XXXXXX/s` over `<folder>` (listenPrivateSocket). */
const STAGING_EXTRA_BYTES = 13;

/** Both the socket path and its staging path fit in a macOS socket address. */
function socketPathFits(path: string): boolean {
  return (
    Buffer.byteLength(path) <= MAX_SOCKET_PATH_BYTES &&
    Buffer.byteLength(dirname(path)) + STAGING_EXTRA_BYTES <= MAX_SOCKET_PATH_BYTES
  );
}

function currentUid(): number | undefined {
  return process.getuid?.();
}

/** The folder holding a socket must be a real folder of this user that others cannot write to. */
async function checkSocketFolder(folder: string): Promise<void> {
  const info = await lstat(folder).catch(() => undefined);
  if (!info) throw new Error(`The socket folder does not exist: ${folder}`);
  if (!info.isDirectory()) throw new Error(`The socket folder is not a folder: ${folder}`);
  const uid = currentUid();
  if (uid !== undefined && info.uid !== uid) throw new Error(`The socket folder belongs to another user: ${folder}`);
  if ((info.mode & 0o022) !== 0) throw new Error(`Other users can write to the socket folder ${folder}; choose a private folder.`);
}

/**
 * `<state>/serve.sock`, or, when that is longer than a macOS socket path may be, a socket in this
 * user's private folder under the temporary folder, named after the state folder.
 */
export async function defaultSocketPath(stateDir: string): Promise<string> {
  const preferred = join(stateDir, "serve.sock");
  if (socketPathFits(preferred)) return preferred;
  const folder = join(tmpdir(), `orvlet-serve-${currentUid() ?? "user"}`);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await checkSocketFolder(folder);
  return join(folder, `${createHash("sha256").update(stateDir).digest("hex").slice(0, 16)}.sock`);
}

function socketAnswers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(path);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
}

/**
 * Makes `path` usable for a new socket: nothing there, or a stale socket of this user (removed).
 * Anything else (a file, folder or link, another user's socket, or a socket a live server answers
 * on) is refused and left untouched.
 */
export async function claimSocketPath(path: string): Promise<void> {
  if (!socketPathFits(path))
    throw new Error(`The socket path is too long for macOS (${path}); pass --socket with a shorter path.`);
  await checkSocketFolder(dirname(path));
  const info = await lstat(path).catch(() => undefined);
  if (!info) return;
  const uid = currentUid();
  if (!info.isSocket()) throw new Error(`${path} exists and is not a socket; it is left untouched.`);
  if (uid !== undefined && info.uid !== uid) throw new Error(`${path} belongs to another user; it is left untouched.`);
  if (await socketAnswers(path)) throw new Error(`Another server is listening on ${path}.`);
  await rm(path);
}

/**
 * Listens on `path` with a 0600 socket without touching the process umask: the socket is bound in a
 * new 0700 folder next to `path` (nobody else can reach it there), set to 0600, then hard-linked to
 * `path` (which fails when anything is there); the staging name is removed. On failure the server is closed.
 */
export async function listenPrivateSocket(server: Server, path: string): Promise<void> {
  const staging = await mkdtemp(join(dirname(path), ".os-"));
  const temporary = join(staging, "s");
  try {
    if (Buffer.byteLength(temporary) > MAX_SOCKET_PATH_BYTES)
      throw new Error(`The socket path is too long for macOS (${path}); pass --socket with a shorter path.`);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(temporary, () => {
        server.off("error", reject);
        resolve();
      });
    });
    try {
      await chmod(temporary, 0o600);
      // A hard link fails when anything exists at `path`, so a server starting at the same moment
      // can never have its live socket replaced (rename would replace it silently).
      await link(temporary, path);
    } catch (error) {
      await new Promise((done) => server.close(done));
      throw error instanceof Error && (error as NodeJS.ErrnoException).code === "EEXIST"
        ? new Error(`Another server claimed ${path} at the same time.`)
        : error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
