export type TargetPlatformOs = "darwin";
export type TargetPlatformArch = "arm64";

export interface TargetPlatform {
  os: TargetPlatformOs;
  arch: TargetPlatformArch;
  key: string;
  npmOs: TargetPlatformOs;
  npmCpu: TargetPlatformArch;
}

export function getTargetPlatform(): TargetPlatform;
export function resolvePlatformKeyForPackagedApp(): string;
