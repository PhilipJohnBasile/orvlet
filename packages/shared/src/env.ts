export type OrvletEnv = "test" | "production";
/** Identification of the installation package: determines the application name, app id, Electron data directory and update strategy; orthogonal to the backend environment `OrvletEnv`. */
export type OrvletProductFlavor = "production" | "preview";

// In non-build environments (such as e2e-test mocha), the define is absent; use a typeof check + fallback to avoid ReferenceError
declare const __ORVLET_ENV__: string;
declare const __ORVLET_PRODUCT_FLAVOR__: string;

export function normalizeOrvletEnv(value: string | undefined): OrvletEnv {
  return value?.trim().toLowerCase() === "production" ? "production" : "test";
}

export const ORVLET_ENV = normalizeOrvletEnv(
  typeof __ORVLET_ENV__ !== "undefined" ? __ORVLET_ENV__ : undefined,
);

/**
 * The following is the backend environment mapping (test → preview, production → production).
 * Setting `ORVLET_PREVIEW_IDENTITY=1` injects an explicit preview identity, so the preview build connects to the production backend;
 * bundles that do not get the injected define (web, CLI, tests) keep the old single-axis vocabulary.
 */
export function normalizeOrvletProductFlavor(
  value: string | undefined,
  orvletEnv: OrvletEnv,
): OrvletProductFlavor {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "production" || normalized === "preview") {
    return normalized;
  }
  return orvletEnv === "production" ? "production" : "preview";
}

export const ORVLET_PRODUCT_FLAVOR = normalizeOrvletProductFlavor(
  typeof __ORVLET_PRODUCT_FLAVOR__ !== "undefined" ? __ORVLET_PRODUCT_FLAVOR__ : undefined,
  ORVLET_ENV,
);
export const ORVLET_APP_VERSION_ENV = "ORVLET_APP_VERSION" as const;
export const ORVLET_BUILD_COMMIT_ID_ENV = "ORVLET_BUILD_COMMIT_ID" as const;

// ── Runtime environment variables (not bundled at compile time; read from process.env at startup) ──
// Enable debug mode; the value is the inspect-brk port, e.g. ORVLET_DEBUG=9230
export const RUNTIME_ORVLET_DEBUG =
  typeof process !== "undefined" ? process.env.ORVLET_DEBUG : undefined;
