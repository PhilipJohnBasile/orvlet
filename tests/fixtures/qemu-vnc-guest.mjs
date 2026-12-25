// A real VNC guest for the VNC framebuffer preview acceptance (specs/vnc-framebuffer-preview.md):
// QEMU's own RFB server in front of an x86_64 UEFI guest with no disks, so the firmware drops into
// the UEFI Interactive Shell. Everything stays on this Mac: the VNC listener is on loopback only,
// the guest has no network device, QMP is a Unix socket in the run directory, and the firmware
// variables are a disposable copy. QEMU's own screendump is the ground truth for what the viewer
// must show, its input trace records what the RFB client delivered, and the guest's serial console
// mirrors the shell so typed text can be read back.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFile, readFile, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const QEMU_TRACE_EVENTS = [
  "input_event_*",
  "vnc_client_connect",
  "vnc_client_disconnect_finish",
  "vnc_auth_start",
  "vnc_auth_pass",
  "vnc_auth_fail",
];

/** Parses a binary PPM (P6, maxval 255) screendump into its RGB bytes. */
export function parsePpm(data) {
  let offset = 0;
  const fields = [];
  while (fields.length < 4) {
    while (/\s/u.test(String.fromCharCode(data[offset]))) offset += 1;
    if (data[offset] === 0x23) {
      while (data[offset] !== 0x0a) offset += 1;
      continue;
    }
    const start = offset;
    while (!/\s/u.test(String.fromCharCode(data[offset]))) offset += 1;
    fields.push(data.toString("latin1", start, offset));
  }
  offset += 1;
  const [magic, width, height, maxval] = fields;
  if (magic !== "P6" || maxval !== "255") throw new Error(`Unexpected screendump header ${fields.join(" ")}`);
  const rgb = data.subarray(offset, offset + Number(width) * Number(height) * 3);
  return { width: Number(width), height: Number(height), rgb, sha256: createHash("sha256").update(rgb).digest("hex") };
}

/** The guest console as text: terminal escapes and carriage returns removed. */
const TERMINAL_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;=?]*[A-Za-z]`, "gu");
export function plainConsole(text) {
  return text.replace(TERMINAL_ESCAPE, "").replace(/\r/gu, "");
}

class QmpClient {
  #buffer = "";
  #waiters = [];
  constructor(socket) {
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      this.#buffer += chunk;
      let index;
      while ((index = this.#buffer.indexOf("\n")) >= 0) {
        const line = this.#buffer.slice(0, index).trim();
        this.#buffer = this.#buffer.slice(index + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        if ("return" in message || "error" in message) this.#waiters.shift()?.(message);
      }
    });
  }
  async execute(command, args) {
    const answer = new Promise((resolve) => this.#waiters.push(resolve));
    this.socket.write(`${JSON.stringify({ execute: command, ...(args ? { arguments: args } : {}) })}\n`);
    const message = await answer;
    if (message.error) throw new Error(`QMP ${command}: ${message.error.desc}`);
    return message.return;
  }
}

async function connectQmp(path, deadline) {
  for (;;) {
    try {
      const socket = createConnection(path);
      await once(socket, "connect");
      return socket;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await delay(100);
    }
  }
}

/**
 * Starts the guest paused (`-S`). `display` is the VNC display number (port 5900 + display);
 * `listen` is the loopback host QEMU listens on ("localhost" binds both 127.0.0.1 and ::1).
 */
export async function startQemuVncGuest({ qemu, firmwareDir, directory, display, password, listen = "localhost" }) {
  await copyFile(join(firmwareDir, "edk2-i386-vars.fd"), join(directory, "vars.fd"));
  const qmpPath = join(directory, "qmp.sock");
  const logPath = join(directory, "qemu-trace.log");
  const serialPath = join(directory, "guest-serial.log");
  const args = [
    "-nodefaults",
    "-machine", "q35",
    "-m", "256",
    "-accel", "tcg",
    "-drive", `if=pflash,format=raw,readonly=on,file=${join(firmwareDir, "edk2-x86_64-code.fd")}`,
    "-drive", `if=pflash,format=raw,file=${join(directory, "vars.fd")}`,
    "-device", "VGA",
    "-device", "qemu-xhci",
    "-device", "usb-tablet",
    "-serial", `file:${serialPath}`,
    "-object", `secret,id=vncpw,data=${password}`,
    "-display", "none",
    "-vnc", `${listen}:${display},password-secret=vncpw`,
    "-qmp", `unix:${qmpPath},server=on,wait=off`,
    "-D", logPath,
    "-d", QEMU_TRACE_EVENTS.map((event) => `trace:${event}`).join(","),
    "-S",
  ];
  const child = spawn(qemu, args, { detached: true, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exited = once(child, "exit");
  const socket = await connectQmp(qmpPath, Date.now() + 15_000).catch((error) => {
    throw new Error(`QEMU did not start: ${error.message}\n${stderr}`);
  });
  const qmp = new QmpClient(socket);
  await new Promise((resolve) => setTimeout(resolve, 100));
  await qmp.execute("qmp_capabilities");
  const port = 5900 + display;
  let dumps = 0;

  const guest = {
    pid: child.pid,
    port,
    args: args.map((arg) => (arg.startsWith("secret,") ? "secret,id=vncpw,data=<test password>" : arg)),
    paths: { qmp: qmpPath, trace: logPath, serial: serialPath },
    qmp: (command, commandArgs) => qmp.execute(command, commandArgs),
    hmp: (commandLine) => qmp.execute("human-monitor-command", { "command-line": commandLine }),
    async status() {
      return (await qmp.execute("query-status")).status;
    },
    pause: () => qmp.execute("stop"),
    resume: () => qmp.execute("cont"),
    /** QEMU's own rendering of the guest display. */
    async screendump(label = "screen") {
      dumps += 1;
      const file = join(directory, `qemu-${String(dumps).padStart(2, "0")}-${label}.ppm`);
      await qmp.execute("screendump", { filename: file });
      return { file, ...parsePpm(await readFile(file)) };
    },
    /** Routes pointer input to the absolute USB tablet, so traced positions are framebuffer pixels. */
    async useTablet() {
      const mice = await guest.hmp("info mice");
      const tablet = /Mouse #(\d+): QEMU HID Tablet/u.exec(mice);
      if (!tablet) throw new Error(`No USB tablet in:\n${mice}`);
      await guest.hmp(`mouse_set ${tablet[1]}`);
      return guest.hmp("info mice");
    },
    async traceText() {
      return readFile(logPath, "utf8").catch(() => "");
    },
    async serialText() {
      return plainConsole(await readFile(serialPath, "latin1").catch(() => ""));
    },
    async traceSize() {
      return (await stat(logPath).catch(() => ({ size: 0 }))).size;
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        await Promise.race([qmp.execute("quit").catch(() => undefined), delay(2_000)]);
        await Promise.race([exited, delay(3_000)]);
      }
      socket.destroy();
      if (child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // Already gone.
        }
        await Promise.race([exited, delay(3_000)]);
      }
      return { exitCode: child.exitCode, signal: child.signalCode };
    },
  };
  return guest;
}
