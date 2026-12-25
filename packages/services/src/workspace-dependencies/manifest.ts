import type { ManagedRuntimeId, ManagedRuntimePlatform } from "./contract.js";

export type { ManagedRuntimeId, ManagedRuntimePlatform } from "./contract.js";

export interface ManagedRuntimeArtifact {
  runtime: ManagedRuntimeId;
  version: string;
  url: string;
  sha256: string;
  maxBytes: number;
  executableRelativePath: string;
  expectedVersionOutput: RegExp;
}

const NODE_ARTIFACTS: Record<ManagedRuntimePlatform, ManagedRuntimeArtifact> = {
  "darwin-arm64": {
    runtime: "node",
    version: "26.12.0",
    url: "https://nodejs.org/dist/v26.12.0/node-v26.12.0-darwin-arm64.tar.gz",
    sha256: "2a154d4a5458930e0a2d6a1ecf64eddf5a2b3e1c13636b609c2ecb042e8c4553",
    maxBytes: 128 * 1024 * 1024,
    executableRelativePath: "bin/node",
    expectedVersionOutput: /^v26\.12\.0(?:\r?\n|$)/u,
  },
  "linux-arm64": {
    runtime: "node",
    version: "26.12.0",
    url: "https://nodejs.org/dist/v26.12.0/node-v26.12.0-linux-arm64.tar.gz",
    sha256: "ec53c915c3fdd8786c5685abd25ae3fe9fba0692307f9811d7caaadea1bcaf03",
    maxBytes: 128 * 1024 * 1024,
    executableRelativePath: "bin/node",
    expectedVersionOutput: /^v26\.12\.0(?:\r?\n|$)/u,
  },
  "linux-x64": {
    runtime: "node",
    version: "26.12.0",
    url: "https://nodejs.org/dist/v26.12.0/node-v26.12.0-linux-x64.tar.gz",
    sha256: "d9f88af72ad34f7ddf8e67289829f1698f54b6254f7d4f54b7453117ff1a3d2c",
    maxBytes: 128 * 1024 * 1024,
    executableRelativePath: "bin/node",
    expectedVersionOutput: /^v26\.12\.0(?:\r?\n|$)/u,
  },
};

const PYTHON_RELEASE = "20260901";
const PYTHON_VERSION = "3.12.14";

const PYTHON_ARTIFACTS: Record<ManagedRuntimePlatform, ManagedRuntimeArtifact> = {
  "darwin-arm64": {
    runtime: "python",
    version: PYTHON_VERSION,
    url: `https://github.com/astral-sh/python-build-standalone/releases/download/${PYTHON_RELEASE}/cpython-${PYTHON_VERSION}%2B${PYTHON_RELEASE}-aarch64-apple-darwin-install_only_stripped.tar.gz`,
    sha256: "81a359f1cfadd4da11766534c5913791cea55f26e1bb902cacd2a531bb1e4b2b",
    maxBytes: 96 * 1024 * 1024,
    executableRelativePath: "bin/python3",
    expectedVersionOutput: /^Python 3\.12\.14(?:\r?\n|$)/u,
  },
  "linux-arm64": {
    runtime: "python",
    version: PYTHON_VERSION,
    url: `https://github.com/astral-sh/python-build-standalone/releases/download/${PYTHON_RELEASE}/cpython-${PYTHON_VERSION}%2B${PYTHON_RELEASE}-aarch64-unknown-linux-gnu-install_only_stripped.tar.gz`,
    sha256: "577b4bec0793ad1ff0cbff9adbd0df078eddde38a4c41bf5d83ad381a85ee39d",
    maxBytes: 96 * 1024 * 1024,
    executableRelativePath: "bin/python3",
    expectedVersionOutput: /^Python 3\.12\.14(?:\r?\n|$)/u,
  },
  "linux-x64": {
    runtime: "python",
    version: PYTHON_VERSION,
    url: `https://github.com/astral-sh/python-build-standalone/releases/download/${PYTHON_RELEASE}/cpython-${PYTHON_VERSION}%2B${PYTHON_RELEASE}-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz`,
    sha256: "72748da13197c1fb161e3afeef20a6a385ff24f2165e6e2758e47008e7faba4c",
    maxBytes: 96 * 1024 * 1024,
    executableRelativePath: "bin/python3",
    expectedVersionOutput: /^Python 3\.12\.14(?:\r?\n|$)/u,
  },
};

export function managedRuntimePlatform(
  platform: string = process.platform,
  arch: string = process.arch,
): ManagedRuntimePlatform | null {
  const value = `${platform}-${arch}`;
  return value in NODE_ARTIFACTS ? (value as ManagedRuntimePlatform) : null;
}

export function managedRuntimeArtifacts(
  platform: ManagedRuntimePlatform,
): ManagedRuntimeArtifact[] {
  return [NODE_ARTIFACTS[platform], PYTHON_ARTIFACTS[platform]];
}

export function managedRuntimeArchiveRoot(
  platform: ManagedRuntimePlatform,
  runtime: ManagedRuntimeId,
): string {
  // Node release archives contain a top-level version directory; Python's install-only archives
  // contain a top-level `python` directory. Both are removed while extracting.
  return runtime === "node" ? `node-v${NODE_ARTIFACTS[platform].version}-${platform}` : "python";
}
