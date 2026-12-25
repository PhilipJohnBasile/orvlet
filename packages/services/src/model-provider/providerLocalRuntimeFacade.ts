import type { LocalRuntimeOperations } from "./providerLocalRuntimeOperations.js";

/** Maps Host local-runtime operations into the provider-settings service, with one unavailable boundary. */
export function createLocalRuntimeFacadeOperations(
  localRuntimes?: LocalRuntimeOperations,
): LocalRuntimeOperations {
  const localUnavailable = () =>
    Promise.reject(new Error("Local model management is not available in this environment."));
  return {
    listLocalRuntimes: localRuntimes
      ? (extra) => localRuntimes.listLocalRuntimes(extra)
      : localUnavailable,
    pullLocalModel: localRuntimes
      ? (target) => localRuntimes.pullLocalModel(target)
      : localUnavailable,
    cancelLocalModelPull: localRuntimes
      ? (pullId) => localRuntimes.cancelLocalModelPull(pullId)
      : localUnavailable,
    listLocalModelPulls: localRuntimes
      ? () => localRuntimes.listLocalModelPulls()
      : localUnavailable,
    deleteLocalModel: localRuntimes
      ? (target) => localRuntimes.deleteLocalModel(target)
      : localUnavailable,
    loadLocalModel: localRuntimes
      ? (target) => localRuntimes.loadLocalModel(target)
      : localUnavailable,
    unloadLocalModel: localRuntimes
      ? (target) => localRuntimes.unloadLocalModel(target)
      : localUnavailable,
    createLocalModelContextCopy: localRuntimes
      ? (target) => localRuntimes.createLocalModelContextCopy(target)
      : localUnavailable,
    createLocalModelFromModelfile: localRuntimes
      ? (target) => localRuntimes.createLocalModelFromModelfile(target)
      : localUnavailable,
    getLocalMachineMemory: localRuntimes ? () => localRuntimes.getLocalMachineMemory() : localUnavailable,
    readProviderParallelSlots: localRuntimes
      ? (baseUrl) => localRuntimes.readProviderParallelSlots(baseUrl)
      : localUnavailable,
    listLocalRuntimeApps: localRuntimes ? () => localRuntimes.listLocalRuntimeApps() : localUnavailable,
    openLocalRuntimeApp: localRuntimes
      ? (templateId) => localRuntimes.openLocalRuntimeApp(templateId)
      : localUnavailable,
    runConcurrencyKneeBenchmark: localRuntimes?.runConcurrencyKneeBenchmark
      ? (request) => localRuntimes.runConcurrencyKneeBenchmark!(request)
      : localUnavailable,
    onDidChangeLocalModelPull: localRuntimes
      ? localRuntimes.onDidChangeLocalModelPull
      : () => ({ dispose: () => {} }),
  };
}
