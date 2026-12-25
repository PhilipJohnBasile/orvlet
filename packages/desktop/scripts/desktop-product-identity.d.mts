export type DesktopProductFlavor = "production" | "preview";
export type DesktopProductEnvironment = Readonly<Record<string, string | undefined>>;
export interface DesktopProductIdentity {
  readonly flavor: DesktopProductFlavor;
  readonly appId: string;
  readonly productName: string;
  /** macOS widgets app group (team-prefixed for production Orvlet.app; null for preview unless overridden). */
  readonly widgetAppGroup: string | null;
}
export const ORVLET_PREVIEW_IDENTITY_ENV: "ORVLET_PREVIEW_IDENTITY";
export const desktopProductIdentities: Readonly<
  Record<DesktopProductFlavor, Readonly<DesktopProductIdentity>>
>;
export function isPreviewIdentityRequested(env?: DesktopProductEnvironment): boolean;
export function resolveDesktopProductFlavor(env?: DesktopProductEnvironment): DesktopProductFlavor;
export function resolveDesktopProductIdentity(
  env?: DesktopProductEnvironment,
): Readonly<DesktopProductIdentity>;
export function resolveDesktopArtifactSuffix(env?: DesktopProductEnvironment): "_TEST" | "";
