import { spawn } from "node:child_process";
import { lstat, mkdir, realpath } from "node:fs/promises";
import path from "node:path";

export const FFMPEG = process.env.ORVLET_FFMPEG || "/opt/homebrew/bin/ffmpeg";
export const FFPROBE = process.env.ORVLET_FFPROBE || "/opt/homebrew/bin/ffprobe";

export class MediaError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function workspaceRoot() {
  return path.resolve(process.env.ORVLET_MEDIA_WORKSPACE || process.cwd());
}

export function timeoutMs() {
  const raw = Number(process.env.ORVLET_MEDIA_TIMEOUT_MS || 120000);
  return Math.min(Math.max(Number.isFinite(raw) ? raw : 120000, 1000), 600000);
}

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function realRoot() {
  return realpath(workspaceRoot());
}

function checkName(p) {
  if (typeof p !== "string" || p.length === 0 || p.includes("\0")) throw new MediaError("bad_path", "Path must be a non-empty string.");
  if (path.basename(p).startsWith("-")) throw new MediaError("bad_path", "File names may not start with '-'.");
}

export async function resolveInput(p) {
  checkName(p);
  const root = await realRoot();
  if (!inside(root, path.resolve(root, p))) throw new MediaError("outside_workspace", `Input is outside the workspace: ${p}`);
  let real;
  try {
    real = await realpath(path.resolve(root, p));
  } catch {
    throw new MediaError("not_found", `Input does not exist: ${p}`);
  }
  if (!inside(root, real)) throw new MediaError("outside_workspace", `Input is outside the workspace: ${p}`);
  if (!(await lstat(real)).isFile()) throw new MediaError("not_file", `Input is not a regular file: ${p}`);
  return real;
}

export async function resolveOutput(p, overwrite) {
  checkName(p);
  const root = await realRoot();
  const abs = path.resolve(root, p);
  if (!inside(root, abs)) throw new MediaError("outside_workspace", `Output is outside the workspace: ${p}`);
  await mkdir(path.dirname(abs), { recursive: true });
  const dir = await realpath(path.dirname(abs));
  if (!inside(root, dir)) throw new MediaError("outside_workspace", `Output directory escapes the workspace: ${p}`);
  const target = path.join(dir, path.basename(abs));
  let existing = null;
  try {
    existing = await lstat(target);
  } catch {
    existing = null;
  }
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) throw new MediaError("bad_output", `Output exists and is not a regular file: ${p}`);
    if (!overwrite) throw new MediaError("exists", `Output exists; pass overwrite:true to replace it: ${p}`);
  }
  const ext = path.extname(target);
  const partial = path.join(dir, `.${path.basename(target, ext)}.partial-${process.pid}-${Date.now()}${ext}`);
  return { target, partial };
}

export function exec(file, args, { timeout = timeoutMs() } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { shell: false, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const cap = (s, d) => (s + d).slice(-2_000_000);
    child.stdout.on("data", (d) => (stdout = cap(stdout, d)));
    child.stderr.on("data", (d) => (stderr = cap(stderr, d)));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeout);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new MediaError("spawn_failed", `Could not start ${path.basename(file)}: ${e.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(new MediaError("timeout", `${path.basename(file)} exceeded ${timeout} ms and was killed.`));
      resolve({ code, stdout, stderr });
    });
  });
}

export async function ffmpeg(args) {
  const r = await exec(FFMPEG, ["-hide_banner", "-nostdin", "-y", ...args]);
  if (r.code !== 0) throw new MediaError("ffmpeg_failed", `ffmpeg exited ${r.code}: ${r.stderr.trim().split("\n").slice(-4).join(" | ")}`);
  return r;
}
