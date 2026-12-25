import desktopConfigs from "./tsup.config.ts";

const candidateOutDir = process.env.ORVLET_DESKTOP_CANDIDATE_OUT_DIR;
if (!candidateOutDir) throw new Error("ORVLET_DESKTOP_CANDIDATE_OUT_DIR is required");

export default desktopConfigs.map(({ onSuccess: _onSuccess, ...config }) => ({
  ...config,
  outDir: candidateOutDir,
}));
