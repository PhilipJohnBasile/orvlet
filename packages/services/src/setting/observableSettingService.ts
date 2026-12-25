import type { AppSettings } from "@orvlet/shared";
import type { ISettingService } from "./setting.js";

interface SettingServiceUpdatedEvent {
  readonly keys: readonly (keyof AppSettings)[];
}

interface ObservableSettingService extends ISettingService {
  onDidUpdate(listener: (event: SettingServiceUpdatedEvent) => void): () => void;
}

/**
 * For host-internal settings services, send a post-submit notification without expanding the Setting RPC contract.
 * The underlying update reports no failure events.
 */
export function createObservableSettingService(base: ISettingService): ObservableSettingService {
  const listeners = new Set<(event: SettingServiceUpdatedEvent) => void>();
  return {
    ...base,
    onDidUpdate(listener): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async update(patch): Promise<void> {
      await base.update(patch);
      const keys = Object.freeze(Object.keys(patch) as (keyof AppSettings)[]);
      if (keys.length === 0) return;
      const event = Object.freeze({ keys });
      for (const listener of listeners) listener(event);
    },
  };
}
