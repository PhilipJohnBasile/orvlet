// The memory runtime preferences a Host sends to new tasks (specs/memory-auto-recall.md, "Settings
// and protocol"). The local Host and the remote-workspace Host both call this, so the two answers
// cannot drift: Workspace Memory is off unless the user turned it on, and automatic recall is on
// unless the user turned it off (the agent only enables recall while memory itself is on).

/** The settings this derivation reads; anything but an explicit boolean keeps the default. */
export interface MemoryRuntimePreferenceSettings {
  memoryEnabled?: boolean;
  memoryAutoRecallEnabled?: boolean;
}

export interface MemoryRuntimePreferences {
  memoryEnabled: boolean;
  memoryAutoRecallEnabled: boolean;
}

export function memoryRuntimePreferencesFromSettings(settings: MemoryRuntimePreferenceSettings): MemoryRuntimePreferences {
  return {
    memoryEnabled: settings.memoryEnabled === true,
    memoryAutoRecallEnabled: settings.memoryAutoRecallEnabled !== false,
  };
}
