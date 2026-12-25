// Only the JavaScript agent and its plugins are excluded from @electron/osx-sign.
// Both search executables in Contents/Resources/tools require native helper signing.
const RELEASE_SIGN_IGNORE = [
  "[/\\\\]Contents[/\\\\]Resources[/\\\\]orvlet([/\\\\]|$)",
];

/** Resolve signing without allowing local preview flags to override release signing. */
export function resolveMacSigningPolicy({ env = process.env, flavor, targetOs, hostOs = process.platform }) {
  const localFlag = env.ORVLET_MAC_ADHOC_PREVIEW?.trim() ?? "";
  if (!["", "0", "1"].includes(localFlag)) {
    throw new Error("ORVLET_MAC_ADHOC_PREVIEW must be 1 or 0");
  }
  const localPreview = localFlag === "1";
  const installFlag = env.ORVLET_MAC_ADHOC_INSTALL?.trim() ?? "";
  if (!["", "0", "1"].includes(installFlag)) {
    throw new Error("ORVLET_MAC_ADHOC_INSTALL must be 1 or 0");
  }
  const localInstall = installFlag === "1";
  if (localPreview && localInstall) {
    throw new Error("ORVLET_MAC_ADHOC_PREVIEW=1 and ORVLET_MAC_ADHOC_INSTALL=1 cannot be combined");
  }
  const signingFlag = env.ORVLET_ENABLE_MAC_SIGN?.trim() ?? "";
  if (!["", "0", "1"].includes(signingFlag)) {
    throw new Error("ORVLET_ENABLE_MAC_SIGN must be 1 or 0");
  }
  if (localPreview) {
    if (hostOs !== "darwin" || targetOs !== "darwin" || flavor !== "preview") {
      throw new Error("Ad-hoc signing requires a macOS Preview build; set ORVLET_PREVIEW_IDENTITY=1 on macOS");
    }
    if (signingFlag === "1") {
      throw new Error("ORVLET_MAC_ADHOC_PREVIEW=1 cannot be combined with ORVLET_ENABLE_MAC_SIGN=1");
    }
    return {
      identity: "-",
      hardenedRuntime: false,
      notarize: false,
      // Local resources have not passed through the release pre-signing pipeline.
      signIgnore: [],
      forceCodeSigning: false,
    };
  }
  if (localInstall) {
    if (hostOs !== "darwin" || targetOs !== "darwin" || flavor !== "production") {
      throw new Error("Ad-hoc local installation requires a macOS production build");
    }
    if (signingFlag === "1") {
      throw new Error("ORVLET_MAC_ADHOC_INSTALL=1 cannot be combined with ORVLET_ENABLE_MAC_SIGN=1");
    }
    return {
      identity: "-",
      hardenedRuntime: false,
      notarize: false,
      // This one-time local replacement has not passed through the release pre-signing pipeline.
      signIgnore: [],
      forceCodeSigning: false,
    };
  }

  const rawIdentity = env.APPLE_SIGNING_IDENTITY || env.CSC_NAME;
  const identity = rawIdentity?.trim().replace(/^Developer ID Application:\s*/, "") || undefined;
  const productionSigning = flavor === "production" && hostOs === "darwin" && targetOs === "darwin" && signingFlag !== "0";
  const enabled = productionSigning || (signingFlag === "1" && Boolean(identity));
  if (flavor === "preview" && signingFlag === "1" && !identity) {
    throw new Error("Orvlet Preview macOS packaging requires APPLE_SIGNING_IDENTITY or CSC_NAME when ORVLET_ENABLE_MAC_SIGN=1");
  }
  return {
    identity: enabled ? identity : null,
    hardenedRuntime: enabled,
    // Release notarization remains in the existing external pipeline.
    notarize: false,
    signIgnore: [...RELEASE_SIGN_IGNORE],
    // A production replacement must not silently lose its stable certificate identity.
    forceCodeSigning: productionSigning,
  };
}
