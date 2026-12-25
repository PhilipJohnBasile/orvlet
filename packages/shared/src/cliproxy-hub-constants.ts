// Stable protocol names and request bounds for the manually refreshed CLIProxyAPI hub.
export const CLIPROXY_HUB_SETTINGS_VERSION = 1 as const;
export const CLIPROXY_HUB_CREDENTIAL_PREFIX = "cliproxy-hub:";
export const CLIPROXY_HUB_REQUEST_TIMEOUT_MS = 10_000;
export const CLIPROXY_HUB_READ_TIMEOUT_MS = 20_000;
export const CLIPROXY_HUB_MAX_ACCOUNTS = 50;
export const CLIPROXY_HUB_MAX_BODY_BYTES = 2 * 1024 * 1024;
export const CLIPROXY_HUB_REPORTED_SOURCE = "cliproxyapi-hub";
/** The management API family this client uses (https://help.router-for.me/management/apiv8). */
export const CLIPROXY_HUB_MANAGEMENT_PATH = "/v8/management";

