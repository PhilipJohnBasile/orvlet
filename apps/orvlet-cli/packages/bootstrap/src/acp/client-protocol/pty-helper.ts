// A small pseudo-terminal helper for `_orvlet/command/exec` with `tty` (specs/client-protocol-extensions.md,
// row 1801). Node has no built-in pseudo-terminal and the CLI bundle carries no native module, so
// the command runs under Python's standard-library `pty` module. The helper:
//   argv: rows cols command [args...]
//   stdin  -> terminal input (EOF sends Ctrl-D);   terminal output -> stdout (stdout and stderr merged)
//   fd 4   -> control lines, "R <rows> <cols>" resizes the terminal (the kernel then sends SIGWINCH)
//   SIGTERM/SIGINT/SIGHUP are forwarded to the command's process group.
// Its exit status is the command's (128 + signal when it was killed).
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, join } from "node:path";

export const PTY_HELPER_CONTROL_FD = 4;

export const PTY_HELPER_SOURCE = `
import os, sys, pty, select, struct, fcntl, termios, signal
rows, cols = int(sys.argv[1]), int(sys.argv[2])
argv = sys.argv[3:]
def setsize(fd, r, c):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
pid, master = pty.fork()
if pid == 0:
    try:
        os.close(${PTY_HELPER_CONTROL_FD})
    except OSError:
        pass
    try:
        setsize(0, rows, cols)
    except Exception:
        pass
    try:
        os.execvp(argv[0], argv)
    except OSError:
        os._exit(127)
setsize(master, rows, cols)
def forward(sig, frame):
    try:
        os.killpg(pid, sig)
    except OSError:
        try:
            os.kill(pid, sig)
        except OSError:
            pass
for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(s, forward)
def write_all(fd, data):
    while data:
        n = os.write(fd, data)
        data = data[n:]
ctl = ${PTY_HELPER_CONTROL_FD}
stdin_open = True
pending = b""
while True:
    watch = [master]
    if stdin_open:
        watch.append(0)
    if ctl is not None:
        watch.append(ctl)
    try:
        ready, _, _ = select.select(watch, [], [])
    except InterruptedError:
        continue
    if master in ready:
        try:
            data = os.read(master, 65536)
        except OSError:
            break
        if not data:
            break
        write_all(1, data)
    if stdin_open and 0 in ready:
        data = os.read(0, 65536)
        if not data:
            stdin_open = False
            try:
                write_all(master, b"\\x04")
            except OSError:
                pass
        else:
            try:
                write_all(master, data)
            except OSError:
                pass
    if ctl is not None and ctl in ready:
        data = os.read(ctl, 4096)
        if not data:
            ctl = None
        else:
            pending += data
            while b"\\n" in pending:
                line, pending = pending.split(b"\\n", 1)
                parts = line.split()
                if len(parts) == 3 and parts[0] == b"R":
                    try:
                        setsize(master, int(parts[1]), int(parts[2]))
                    except Exception:
                        pass
_, status = os.waitpid(pid, 0)
if os.WIFEXITED(status):
    sys.exit(os.WEXITSTATUS(status))
sys.exit(128 + os.WTERMSIG(status))
`;

/** The absolute path of python3 on PATH, or undefined. */
export async function findPython(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  for (const directory of (env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, "python3");
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try the next folder.
    }
  }
  return undefined;
}
