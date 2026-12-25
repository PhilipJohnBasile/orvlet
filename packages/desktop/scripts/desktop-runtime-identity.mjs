import { isAbsolute, relative, resolve } from "node:path";

/** Product names and persistent profile names have deliberately different lifecycles.
 * No filesystem writes, migration, credential reads, or network access occur here.
 */
export function resolveDesktopRuntimeIdentity({ development, preview, applicationName }) {
  const explicitName = applicationName?.trim();
  const suffix = development ? " Dev" : preview ? " Preview" : "";
  return {
    applicationName: explicitName || `Orvlet${suffix}`,
    storageName: explicitName || `Orvlet${suffix}`,
  };
}

/** Read an identity override; a blank value counts as unset. */
export function readDesktopIdentityOverride(env, name) {
  return env[name]?.trim() || undefined;
}

/** Resolve the explicit process-only acceptance mode without reading or writing user data. */
export function resolveDesktopBackgroundAcceptance(env) {
  const value = readDesktopIdentityOverride(env, "ORVLET_DESKTOP_BACKGROUND_ACCEPTANCE");
  if (value === undefined || value === "0") return false;
  if (value !== "1") throw new Error("ORVLET_DESKTOP_BACKGROUND_ACCEPTANCE must be 0 or 1");
  const name = readDesktopIdentityOverride(env, "ORVLET_DESKTOP_APPLICATION_NAME");
  if (!name || ["Orvlet", "Orvlet Dev", "Orvlet Preview"].includes(name)) {
    throw new Error("Background acceptance requires a distinct explicit desktop application name");
  }
  const home = readDesktopIdentityOverride(env, "ORVLET_DESKTOP_HOME_DIR");
  if (!home || !isAbsolute(home) || resolve(home) === resolve("/")) {
    throw new Error("Background acceptance requires an absolute isolated desktop home");
  }
  const root = resolve(home);
  for (const key of ["HOME", "USERPROFILE", "ORVLET_DATA_BASE_DIR"]) {
    const path = readDesktopIdentityOverride(env, key);
    if (!path || !isAbsolute(path) || resolve(path) !== root) {
      throw new Error(`Background acceptance requires ${key} to match its isolated desktop home`);
    }
  }
  const paths = ["ORVLET_DESKTOP_USER_DATA_DIR", "ORVLET_DESKTOP_SESSION_DATA_DIR", "ORVLET_STORAGE_DIR",
    "ORVLET_SESSION_DB_PATH", "ORVLET_PERSONAL_PROVIDER_CONFIG_FILE", "ORVLET_HOME"];
  for (const key of paths) {
    const path = readDesktopIdentityOverride(env, key);
    const child = path && relative(root, resolve(path));
    if (!path || !isAbsolute(path) || !child || child === ".." || child.startsWith("../") || isAbsolute(child)) {
      throw new Error(`Background acceptance requires ${key} beneath its isolated desktop home`);
    }
  }
  if (resolve(env.ORVLET_DESKTOP_USER_DATA_DIR.trim()) === resolve(env.ORVLET_DESKTOP_SESSION_DATA_DIR.trim())) {
    throw new Error("Background acceptance requires distinct Electron userData and sessionData paths");
  }
  const defaultUserData = readDesktopIdentityOverride(env, "ORVLET_DESKTOP_USE_ELECTRON_DEFAULT_USER_DATA");
  if (defaultUserData && defaultUserData !== "0") {
    throw new Error("Background acceptance cannot use Electron default userData");
  }
  return true;
}
