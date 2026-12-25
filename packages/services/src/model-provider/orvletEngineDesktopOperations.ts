import type { OrvletEngineCacheAction, OrvletEngineCacheResult, OrvletEngineUpgradeReview } from "@orvlet/shared/orvlet-engine";
import type { OrvletEngineApiKey, OrvletEngineApiSnapshot, OrvletEngineExampleRequest, OrvletEngineExampleResult } from "@orvlet/shared/orvlet-engine-api";
import type { OrvletEnginePort } from "./orvletEnginePort.js";

export interface OrvletEngineDesktopOperations {
  getOrvletEngineApiSnapshot(): Promise<OrvletEngineApiSnapshot>;
  revealOrvletEngineApiKey(epoch: string): Promise<OrvletEngineApiKey>;
  rotateOrvletEngineApiKey(epoch: string): Promise<OrvletEngineApiSnapshot>;
  runOrvletEngineApiExample(epoch: string, request: OrvletEngineExampleRequest): Promise<OrvletEngineExampleResult>;
  runOrvletEngineCacheAction(request: OrvletEngineCacheAction): Promise<OrvletEngineCacheResult>;
  reviewOrvletEngineModelUpgrade(model: string): Promise<OrvletEngineUpgradeReview>;
}

export function createOrvletEngineDesktopOperations(
  engine: OrvletEnginePort | undefined,
  unavailable: () => Promise<never>,
): OrvletEngineDesktopOperations {
  return {
    getOrvletEngineApiSnapshot: () => engine?.apiSnapshot?.() ?? unavailable(),
    revealOrvletEngineApiKey: (epoch) => engine?.apiKey?.(epoch) ?? unavailable(),
    rotateOrvletEngineApiKey: (epoch) => engine?.rotateAccessToken?.(epoch) ?? unavailable(),
    runOrvletEngineApiExample: (epoch, request) => engine?.apiExample?.(epoch, request) ?? unavailable(),
    runOrvletEngineCacheAction: (request) => engine?.cacheAction?.(request) ?? unavailable(),
    reviewOrvletEngineModelUpgrade: (model) => engine?.reviewModelUpgrade?.(model) ?? unavailable(),
  };
}
