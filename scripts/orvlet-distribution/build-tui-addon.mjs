// The terminal archive has three targets. A local node-gyp install builds only the host's addon.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { targetParts } from "../../apps/orvlet-cli/packages/cli/scripts/sea-targets.mjs";

const invoke = promisify(execFile);
const nodeInclude = resolve(dirname(process.execPath), "../include/node");

// A target-specific filename alone cannot distinguish a host rebuild from a cross build.
export function assertNativeFormat(bytes, target, name) {
  const { releasePlatform, arch } = targetParts(target);
  const executable = name === "spawn-helper";
  const valid = releasePlatform === "darwin"
    ? bytes.length >= 32
      && bytes.readUInt32LE(0) === 0xfeedfacf // 64-bit Mach-O
      && bytes.readUInt32LE(4) === 0x0100000c // ARM64
      && bytes.readUInt32LE(12) === (executable ? 2 : 8) // MH_EXECUTE or MH_BUNDLE
    : !executable && bytes.length >= 64
      && bytes.subarray(0, 7).toString("hex") === "7f454c46020101" // 64-bit little-endian ELF
      && bytes.readUInt16LE(16) === 3 // ET_DYN
      && bytes.readUInt16LE(18) === (arch === "arm64" ? 183 : 62);
  if (!valid) throw new Error(`Unexpected native format for ${name} on ${target}.`);
}

export async function buildTuiAddon({ packageRoot, stagingDirectory, target }) {
  const { releasePlatform, arch } = targetParts(target);
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("--compile-tui-addon needs an Apple Silicon Mac with Clang and LLVM ld.lld.");
  }
  const version = await readFile(join(nodeInclude, "node_version.h"), "utf8");
  const parts = ["MAJOR", "MINOR", "PATCH"].map((key) =>
    version.match(new RegExp("^#define NODE_" + key + "_VERSION\\s+(\\d+)", "mu"))?.[1],
  );
  if (parts.join(".") !== process.versions.node) {
    throw new Error(`The Node headers in ${nodeInclude} must match Node ${process.versions.node}.`);
  }
  const dir = join(stagingDirectory, "native", target);
  await mkdir(dir, { recursive: true });
  const source = join(packageRoot, "src", "unsafe_pointer.c");
  const flags = ["-std=c11", "-O2", "-fvisibility=hidden", "-fPIC", "-DNODE_GYP_MODULE_NAME=unsafe_pointer", "-I", nodeInclude];
  const darwin = releasePlatform === "darwin";
  const output = join(dir, darwin ? "unsafe_pointer.node" : "unsafe_pointer.glibc.node");
  if (darwin) {
    await invoke("clang", [...flags, "-arch", "arm64", "-bundle", "-undefined", "dynamic_lookup", source, "-o", output]);
  } else {
    // This module uses only Node-API and compiler-provided integer and boolean types.
    // No headers or libraries from the macOS SDK belong in a Linux shared object.
    const triple = arch === "arm64" ? "aarch64-linux-gnu" : "x86_64-linux-gnu";
    const object = join(dir, "unsafe_pointer.o");
    await invoke("clang", ["--target=" + triple, "-ffreestanding", ...flags, "-c", source, "-o", object]);
    await invoke("ld.lld", ["-shared", "-z", "relro", "-z", "now", "-z", "noexecstack", object, "-o", output]);
  }
  const hash = createHash("sha256").update(await readFile(output)).digest("hex");
  console.log(`[orvlet] Built terminal addon ${target} SHA-256 ${hash}`);
  return output;
}
