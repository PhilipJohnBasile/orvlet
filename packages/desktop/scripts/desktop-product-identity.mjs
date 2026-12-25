/**
 * Build-time switch: for the live installation package preview, the frontend and backend are still determined separately by `ORVLET_ENV`.
 * A typical use is `ORVLET_ENV=production ORVLET_PREVIEW_IDENTITY=1`, to connect to the production backend,
 * and install alongside the official `Orvlet Preview` version.
 */
export const ORVLET_PREVIEW_IDENTITY_ENV = "ORVLET_PREVIEW_IDENTITY";

const PRODUCTION_IDENTITY = Object.freeze({
  flavor: "production",
  appId: "dev.orvlet.app",
  productName: "Orvlet",
  // macOS widgets app group (specs/macos-widgets.md, "Packaging"): owner-approved team-prefixed
  // group shared between Developer ID-signed Orvlet.app and Contents/PlugIns/OrvletWidgets.appex
  // (no provisioning profile needed for `<TEAMID>.*` groups). ORVLET_WIDGET_APP_GROUP overrides it
  // for a local build and ORVLET_WIDGET_EXTENSION=0 skips embedding explicitly.
  widgetAppGroup: "LK32373PQQ.dev.orvlet.widgets",
});

const PREVIEW_IDENTITY = Object.freeze({
  flavor: "preview",
  appId: "dev.orvlet.app.preview",
  productName: "Orvlet Preview",
  // Local preview builds are normally ad-hoc signed without Team ID LK32373PQQ and must not share
  // production's group container; set ORVLET_WIDGET_APP_GROUP explicitly to test widgets locally.
  widgetAppGroup: null,
});

export const desktopProductIdentities = Object.freeze({
  production: PRODUCTION_IDENTITY,
  preview: PREVIEW_IDENTITY,
});

function normalizeDesktopOrvletEnv(env) {
  return env.ORVLET_ENV?.trim().toLowerCase() === "production" ? "production" : "test";
}

/**
 * Only the literal `1` enables it (`0` / empty = disabled, matching the CI workflow rules and release gate).
 * The exact comparison `$ORVLET_PREVIEW_IDENTITY == "1"` keeps the same semantics; any other value fails immediately during the build,
 * to avoid `true` being accepted by the YAML routing layer but treated as enabled by the script layer, packaging Preview into the production release directory.
 */
export function isPreviewIdentityRequested(env = process.env) {
  const value = env[ORVLET_PREVIEW_IDENTITY_ENV]?.trim() ?? "";
  if (value === "1") {
    return true;
  }
  if (value === "" || value === "0") {
    return false;
  }
  throw new Error(
    `invalid ${ORVLET_PREVIEW_IDENTITY_ENV}=${env[ORVLET_PREVIEW_IDENTITY_ENV]}; expected 1 or 0`,
  );
}

/**
 * The Product Identity ( flavor)The background environment (`ORVLET_ENV`)There are two axes:
 * - `ORVLET_ENV=test` All is Preview, The test is not officially completed `Orvlet` the identity covering the official installation of the user;
 * - `ORVLET_ENV=production` The default is a formal identity, manifest `ORVLET_PREVIEW_IDENTITY=1` Time to change Preview The identity.
 * Unknown `ORVLET_ENV` Continued by test Processing, and sharing layers normalizeOrvletEnv of fail-safe The default value is consistent.
 */
export function resolveDesktopProductFlavor(env = process.env) {
  if (isPreviewIdentityRequested(env)) {
    return "preview";
  }
  return normalizeDesktopOrvletEnv(env) === "production" ? "production" : "preview";
}

export function resolveDesktopProductIdentity(env = process.env) {
  return desktopProductIdentities[resolveDesktopProductFlavor(env)];
}

/**
 * The name of the product file is marked with a back-end environment, not identity:`_TEST` It appears only on the test back end installation package.
 * Production in the back Preview the package relies on productName (`Orvlet Preview-<version>-...`)Difference with the formal package.
 */
export function resolveDesktopArtifactSuffix(env = process.env) {
  return normalizeDesktopOrvletEnv(env) === "test" ? "_TEST" : "";
}
