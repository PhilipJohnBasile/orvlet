import { parseCalendarReleaseVersion } from "../release-version.mjs";

// Embed a self-contained program. No release value or directory is interpolated into shell code.
export function installScriptSource(baseUrl) {
  return [
    "#!/usr/bin/env sh",
    "set -eu",
    "command -v node >/dev/null || { echo 'orvlet install requires node' >&2; exit 1; }",
    "node --input-type=module - <<'ORVLET_INSTALL'",
    "const calendar = " + parseCalendarReleaseVersion.toString().trimEnd() + ";",
    "await (" + install.toString() + ")(" + JSON.stringify(baseUrl) + ", calendar);",
    "ORVLET_INSTALL",
    "",
  ].join("\n");
}

async function install(defaultUrl, parseVersion) {
  const { execFile } = await import("node:child_process");
  const { createHash } = await import("node:crypto");
  const { createReadStream } = await import("node:fs");
  const { lstat, mkdir, mkdtemp, readFile, readlink, rename, rm, symlink, writeFile } = await import("node:fs/promises");
  const { homedir } = await import("node:os");
  const { dirname, join, resolve } = await import("node:path");
  const { promisify } = await import("node:util");
  const exec = promisify(execFile);
  const tar = (args) => exec("tar", args, {
    maxBuffer: 16 * 1024 * 1024,
    env: { PATH: process.env.PATH, LC_ALL: "C", COPYFILE_DISABLE: "1" },
  });
  const info = (path) => lstat(path).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const source = new URL(process.env.ORVLET_DIST_BASE_URL || defaultUrl);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(source.hostname);
  if (source.username || source.password || source.search || source.hash ||
      !(source.protocol === "https:" || (source.protocol === "http:" && local) ||
        (source.protocol === "file:" && !source.hostname))) {
    throw new Error("Use an HTTPS distribution directory or a local test mirror.");
  }
  if (!source.pathname.endsWith("/")) source.pathname += "/";
  const fetchFile = async (path, output) => {
    const args = ["-q", "-fsSL", "--proto-redir", "=https", "--connect-timeout", "20", "--max-time", "600"];
    if (output) args.push("-o", output);
    args.push("--", new URL(path, source).href);
    return (await exec("curl", args)).stdout;
  };
  const manifest = JSON.parse(await fetchFile("latest.json"));
  const { version, name, sha256, tarball } = manifest ?? {};
  if (name !== "orvlet" || typeof version !== "string" || !parseVersion(version)
      || tarball !== "orvlet-" + version + ".tar.gz"
      || typeof sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(sha256)) {
    throw new Error("Invalid release manifest");
  }

  const base = resolve(process.env.ORVLET_DIST_HOME || join(homedir(), ".orvlet/runtime"));
  const bin = resolve(process.env.ORVLET_DIST_BIN_DIR || join(homedir(), ".local/bin"));
  const releases = join(base, "releases");
  const target = join(releases, version);
  const active = join(base, "current");
  const command = join(bin, "orvlet");
  const entry = join(active, "bin/orvlet.mjs");
  const current = await info(active);
  if (current && (!current.isSymbolicLink() || dirname(resolve(base, await readlink(active))) !== releases)) {
    throw new Error("Refusing to replace an unrelated current path");
  }
  const existing = await info(command);
  if (existing) {
    const legacy = '#!/usr/bin/env sh\nexec node "' + entry + '" "$@"\n';
    const ours = existing.isSymbolicLink() ? (await readlink(command)) === entry
      : existing.isFile() && existing.size === Buffer.byteLength(legacy) && (await readFile(command, "utf8")) === legacy;
    if (!ours) throw new Error("Refusing to replace an existing command");
  }

  await mkdir(releases, { recursive: true, mode: 0o700 });
  if (!(await lstat(releases)).isDirectory()) throw new Error("Expected a release directory");
  const work = await mkdtemp(join(releases, ".install-"));
  try {
    const checkRuntime = async (path) => {
      const launcher = join(path, "bin/orvlet.mjs");
      const stats = await info(launcher);
      if (!stats?.isFile() || !(stats.mode & 0o100)) throw new Error("Missing executable launcher");
      const pkg = JSON.parse(await readFile(join(path, "package.json"), "utf8"));
      if (pkg.name !== "orvlet-runtime" || pkg.orvletReleaseVersion !== version) {
        throw new Error("Mismatched runtime identity");
      }
    };
    const previous = await info(target);
    const marker = ".archive-sha256";
    if (previous) {
      const proof = join(target, marker);
      if (!previous.isDirectory() || !(await info(proof))?.isFile() || (await readFile(proof, "utf8")) !== sha256) {
        throw new Error("Refusing to overwrite an existing release");
      }
      await checkRuntime(target);
    } else {
      const archive = join(work, "download.tgz");
      await fetchFile("releases/" + version + "/" + tarball, archive);
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(archive)) hash.update(chunk);
      if (hash.digest("hex") !== sha256) throw new Error("Release checksum mismatch");
      const list = async (flags) => (await tar([flags, archive])).stdout.trimEnd().split("\n");
      const paths = await list("-tzf");
      const details = await list("-tvzf");
      if (paths.length !== details.length || details.some((line) => !/^[-d]/u.test(line)) ||
          paths.some((path) => !path.startsWith("orvlet/") || path.split("/").includes(".."))) {
        throw new Error("Unexpected archive entry");
      }
      await tar(["-xzf", archive, "-C", work]);
      const candidate = join(work, "orvlet");
      await checkRuntime(candidate);
      await writeFile(join(candidate, marker), sha256, { flag: "wx", mode: 0o600 });
      await rename(candidate, target);
    }
    await mkdir(bin, { recursive: true });
    const switchLink = join(work, "current");
    await symlink(target, switchLink);
    if (!existing) await symlink(entry, command);
    await rename(switchLink, active);
  } finally {
    // Only our private, randomly named staging directory can be removed.
    await rm(work, { force: true, recursive: true });
  }
  console.log("Orvlet " + version + " installed.");
  console.log("Run orvlet for the terminal or orvlet --web for the web app.");
  if (!(process.env.PATH || "").split(":").includes(bin)) console.log("Add " + bin + " to PATH.");
}
