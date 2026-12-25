/** Reviewed native Metal pins; executable policy remains in Main managedEngines. */
export const MISTRALRS_RECIPE = {
    engine: "mistralrs", name: "mistral.rs (Metal)", sourceUrl: "https://github.com/EricLBuehler/mistral.rs.git",
    revisions: [
      { tag: "v0.9.4", commit: "4400935451da5e2dc7379a3f92fbbada66557f6c", artifact: { url: "https://github.com/EricLBuehler/mistral.rs/releases/download/v0.9.4/mistralrs-metal-aarch64-apple-darwin.tar.gz", sha256: "a8848fe25fccfbfac5a7a3ea173f6ab7d58e4823d7369213d341e0bb5a5e81b1" } },
      { tag: "v0.9.5", commit: "465191d0b0a7e2432d327b0de06204ab3f94d3a2", artifact: { url: "https://github.com/EricLBuehler/mistral.rs/releases/download/v0.9.5/mistralrs-metal-aarch64-apple-darwin.tar.gz", sha256: "dcfb2e6c43692e391e3bfa8a0f1e3140447a492d5af0ae00731476eb67641815" } },
    ],
    buildKind: "release-mistralrs", recipeVersion: 1, licenseFile: "LICENSE", port: 8030,
    diskEstimateBytes: 2 * 1024 ** 3, needsModel: true, webUiPath: "", platforms: ["darwin-arm64"],
    description: "Official native Metal server for an existing local GGUF. Private home, loopback and read-only model sandbox; no agent tools or model downloads.",
    license: { id: "MIT and dependency terms", url: "https://github.com/EricLBuehler/mistral.rs/blob/465191d0b0a7e2432d327b0de06204ab3f94d3a2/LICENSE", notice: "Binary-only release requires locked dependency and Rust source license retention during installation. Model licensing and real inference remain separate." },
  } as const;
