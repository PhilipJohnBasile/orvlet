import process from "node:process";

function normalizeTargetOs(rawOs) {
  const value = (rawOs ?? "").toLowerCase();
  switch (value) {
    case "mac":
    case "macos":
    case "darwin":
    case "osx":
      return "darwin";
    default:
      // The desktop app targets macOS on Apple Silicon (M1-M#) exclusively; remote SSH/Docker
      // hosts receive their runtime via prepare:remote-assets, not from a desktop target.
      throw new Error(`Unsupported target OS: ${rawOs} (the desktop app targets macOS on Apple Silicon only)`);
  }
}

function normalizeTargetArch(rawArch) {
  const value = (rawArch ?? "").toLowerCase();
  switch (value) {
    case "arm64":
    case "aarch64":
      return "arm64";
    default:
      // Intel (x64) Macs and non-ARM architectures are not supported.
      throw new Error(`Unsupported target arch: ${rawArch} (the macOS desktop app is Apple Silicon only)`);
  }
}

export function getTargetPlatform() {
  const targetOs = process.env.ORVLET_TARGET_OS ?? process.platform;
  const targetArch = process.env.ORVLET_TARGET_ARCH ?? process.arch;
  const os = normalizeTargetOs(targetOs);
  const arch = normalizeTargetArch(targetArch);

  return {
    os,
    arch,
    key: `${os}-${arch}`,
    npmOs: os,
    npmCpu: arch,
  };
}

export function resolvePlatformKeyForPackagedApp() {
  return `${process.platform}-${process.arch}`;
}
