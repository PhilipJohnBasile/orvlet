import {
  readDesktopIdentityOverride,
  resolveDesktopRuntimeIdentity,
  type DesktopRuntimeIdentity,
} from "../packages/desktop/scripts/desktop-runtime-identity.mjs";

const identity: DesktopRuntimeIdentity = resolveDesktopRuntimeIdentity({
  development: false,
  preview: false,
  applicationName: undefined,
});

const name: string = identity.applicationName;
const storageName: string = identity.storageName;
const override: string | undefined = readDesktopIdentityOverride(
  { ORVLET_DESKTOP_USER_DATA_DIR: "/tmp/orvlet-profile", ORVLET_DESKTOP_HOME_DIR: undefined },
  "ORVLET_DESKTOP_USER_DATA_DIR",
);
void [name, storageName, override];

// @ts-expect-error Flags are booleans, not stringly typed environment values.
resolveDesktopRuntimeIdentity({ development: "false", preview: false });
// @ts-expect-error A typed result must not silently degrade to any.
const invalid: number = identity.applicationName;
void invalid;
// @ts-expect-error Environment values cannot be arbitrary numbers.
readDesktopIdentityOverride({ ORVLET_DESKTOP_USER_DATA_DIR: 123 }, "ORVLET_DESKTOP_USER_DATA_DIR");
