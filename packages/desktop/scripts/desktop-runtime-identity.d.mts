/** Public types for the side-effect-free desktop identity helpers. */
export interface DesktopRuntimeIdentityOptions {
  development: boolean;
  preview: boolean;
  applicationName?: string | undefined;
}

export interface DesktopRuntimeIdentity {
  applicationName: string;
  storageName: string;
}

export function resolveDesktopRuntimeIdentity(
  options: DesktopRuntimeIdentityOptions,
): DesktopRuntimeIdentity;

export function readDesktopIdentityOverride(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined;

/** Strictly validated opt-in; explicit isolated identity/data paths are required. */
export function resolveDesktopBackgroundAcceptance(
  env: Readonly<Record<string, string | undefined>>,
): boolean;
