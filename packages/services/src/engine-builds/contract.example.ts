// Example use of the engine-builds contract: evaluate the baseline and one agent candidate, seal
// both, and let the user select the eligible one.
import type { IEngineBuildService, SealManifest } from "./contract.js";

export async function baselineAndOneCandidate(service: IEngineBuildService, runId: string): Promise<SealManifest | null> {
  await service.evaluate(runId, "baseline");
  const candidate = await service.proposeCandidate(runId, {
    author: "agent:example", rationale: "Compiled decode graphs.", profile: { compiledGraphs: true },
    techniques: ["compiled-graphs"], rejectedAlternatives: [],
  });
  const { evaluation } = await service.evaluate(runId, candidate.candidateId);
  await service.seal(runId, "baseline");
  if (!evaluation) return null;
  const sealed = await service.seal(runId, candidate.candidateId);
  if (sealed.evaluation.eligible) await service.select(runId, candidate.candidateId, "user");
  return sealed;
}
