/** Artifact-only recipe; explicit official stable checks supply immutable SHA512 revisions. */
export const LLMSTER_RECIPE = {
    engine: "lmstudio-llmster", name: "LM Studio / llmster", sourceUrl: "https://lmstudio.ai/install.sh",
    revisions: [], buildKind: "release-llmster", recipeVersion: 1, licenseFile: "LICENSE",
    port: 8031, diskEstimateBytes: 12 * 1024 ** 3, needsModel: true, webUiPath: "", platforms: ["darwin-arm64"],
    license: { id: "Original LM Studio terms and bundled notices", url: "https://lmstudio.ai/app-terms",
      notice: "Direct official download; original distribution, notices, private HOME and bundled Nomic weights are retained on removal. No redistribution clearance is claimed." },
    description: "Official full llmster distribution verified with SHA512. Private bootstrap and owned daemon; existing library model only. Daemon, app, SDK and runtime versions are separate streams.",
  } as const;
