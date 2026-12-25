// Open at login (specs/native-desktop-edges.md, "Window placement and login"). The operating system
// is the only source of truth; unpackaged development builds never register a login item, so a
// developer's Electron binary is never added to Login Items. Pure.
import type { OpenAtLoginState } from "@orvlet/shared";

export const UNSUPPORTED_OPEN_AT_LOGIN: OpenAtLoginState = {
  supported: false,
  openAtLogin: false,
  requiresApproval: false,
};

export function isOpenAtLoginSupported(input: { packaged: boolean; platform: NodeJS.Platform }): boolean {
  // Apple Silicon macOS login items only.
  return input.packaged && input.platform === "darwin";
}

export function resolveOpenAtLoginState(input: {
  packaged: boolean;
  platform: NodeJS.Platform;
  read: () => { openAtLogin: boolean; status?: string };
}): OpenAtLoginState {
  if (!isOpenAtLoginSupported(input)) return UNSUPPORTED_OPEN_AT_LOGIN;
  const settings = input.read();
  return {
    supported: true,
    openAtLogin: settings.openAtLogin,
    requiresApproval: input.platform === "darwin" && settings.status === "requires-approval",
  };
}
