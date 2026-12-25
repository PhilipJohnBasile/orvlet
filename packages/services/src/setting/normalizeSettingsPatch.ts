import type { AppSettingsPatch } from "@orvlet/shared";

export function normalizeSettingsPatch(patch: AppSettingsPatch): AppSettingsPatch {
  const normalizedPatch = { ...patch };
  // JSON-safe cap resets become own-key absence only after the public RPC receipt.
  for (const key of ["orvletEngineMemoryLimitBytes", "orvletEngineCacheLimitBytes", "orvletEngineWiredLimitBytes", "orvletEngineFreeMemoryMarginBytes", "orvletEngineDefaultThinkingBudget", "maxRemoteEnvironments"] as const) {
    if (normalizedPatch[key] === null) normalizedPatch[key] = undefined;
  }

  if (
    "locale" in normalizedPatch &&
    !("localePreference" in normalizedPatch) &&
    typeof normalizedPatch.locale === "string"
  ) {
    // locale now only means the actual language that has been parsed; localePreference is the user preference.
    // For compatibility with old calls that only write locale, treat it as the user's explicit choice of a fixed language, avoiding system re-detection on the next start.
    normalizedPatch.localePreference = normalizedPatch.locale;
  }

  if (
    "terminalFontFamily" in normalizedPatch &&
    typeof normalizedPatch.terminalFontFamily === "string"
  ) {
    // The terminal font override needs to support returning to automatic detection from the system profile after it is cleared.
    // RPC transport will consume undefined; set the empty value to undefined here to avoid old fonts remaining.
    const trimmedTerminalFontFamily = normalizedPatch.terminalFontFamily.trim();
    normalizedPatch.terminalFontFamily =
      trimmedTerminalFontFamily.length > 0 ? trimmedTerminalFontFamily : undefined;
  }

  if (
    "terminalShellPreference" in normalizedPatch &&
    typeof normalizedPatch.terminalShellPreference === "string"
  ) {
    const trimmedShellPreference = normalizedPatch.terminalShellPreference.trim();
    normalizedPatch.terminalShellPreference =
      trimmedShellPreference.length > 0 ? trimmedShellPreference : "default";
  }

  if ("httpProxy" in normalizedPatch && typeof normalizedPatch.httpProxy === "string") {
    // Clean agent now means an explicit direct connection; it no longer returns the user's shell environment variables.
    // RPC will become undefined; set it to undefined here to prevent the old agent from remaining in setting.json.
    const trimmedHttpProxy = normalizedPatch.httpProxy.trim();
    normalizedPatch.httpProxy = trimmedHttpProxy.length > 0 ? trimmedHttpProxy : undefined;
  }

  if (
    "httpProxyNoProxy" in normalizedPatch &&
    typeof normalizedPatch.httpProxyNoProxy === "string"
  ) {
    // No Proxy is part of the agent strategy, and the old value must be deleted when it is empty.
    // Otherwise, on next startup the agent/renderer will still be outside the explicit agent.
    const trimmedHttpProxyNoProxy = normalizedPatch.httpProxyNoProxy.trim();
    normalizedPatch.httpProxyNoProxy =
      trimmedHttpProxyNoProxy.length > 0 ? trimmedHttpProxyNoProxy : undefined;
  }

  if (
    "httpProxyCaCertPath" in normalizedPatch &&
    typeof normalizedPatch.httpProxyCaCertPath === "string"
  ) {
    // Custom CA must come from the settings page display path; the old value should be deleted when the input is empty.
    // Otherwise, after reboot the agent will continue to inject NODE_EXTRA_CA_CERTS.
    const trimmedHttpProxyCaCertPath = normalizedPatch.httpProxyCaCertPath.trim();
    normalizedPatch.httpProxyCaCertPath =
      trimmedHttpProxyCaCertPath.length > 0 ? trimmedHttpProxyCaCertPath : undefined;
  }

  // Row 1909: the SOCKS5 address and the PAC address are text fields; blank removes the old value.
  for (const key of ["httpProxySocks5", "httpProxyPacUrl"] as const) {
    if (key in normalizedPatch && typeof normalizedPatch[key] === "string") {
      const trimmed = normalizedPatch[key].trim();
      normalizedPatch[key] = trimmed.length > 0 ? trimmed : undefined;
    }
  }

  return normalizedPatch;
}
