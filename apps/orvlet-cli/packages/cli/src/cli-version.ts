declare const __CLI_VERSION__: string | undefined;

/** Build-time CLI version (`__CLI_VERSION__` is defined by scripts/build.mjs). */
export const CLI_VERSION = typeof __CLI_VERSION__ === "string" ? __CLI_VERSION__ : "0.0.0";
