// One adapter owns one live provider handle. The manager's key is private to that adapter.
// A deadline closes only the captured handle, never the runtime, task or workspace.
import { ProviderSessionEvictionManager } from "@orvlet/shared/external-agents-node";

const SLOT = "provider";

export class ProviderIdleDeadline {
  private readonly sessions: ProviderSessionEvictionManager;
  private deadline?: ReturnType<typeof setTimeout>;
  private generation?: number;
  private commands = 0;

  constructor(timeoutMs: number | undefined, private readonly onReleased: () => void) {
    this.sessions = new ProviderSessionEvictionManager({
      nativeResumeIdleMs: timeoutMs,
      nonResumeIdleMs: timeoutMs,
    });
  }

  cancel(): void {
    if (this.deadline) clearTimeout(this.deadline);
    this.deadline = undefined;
    this.sessions.unregister(SLOT, this.generation);
    this.generation = undefined;
  }

  // A turn already cancels and rearms its deadline. Short, potentially overlapping commands
  // (changing an option, compacting, forking, rewinding) also keep the handle alive.
  async during<T>(operation: Promise<T>): Promise<T> {
    this.cancel();
    this.commands++;
    try {
      return await operation;
    } finally {
      if (--this.commands === 0) this.onReleased();
    }
  }

  schedule(supportsNativeResume: boolean, evict: () => Promise<void> | void): void {
    this.cancel();
    if (this.commands > 0) return;
    const generation = this.sessions.register({ sessionKey: SLOT, supportsNativeResume, evict });
    this.generation = generation;
    const delay = this.sessions.idleThresholdMs(supportsNativeResume);
    const due = Date.now() + delay;
    const expire = () => {
      if (generation !== this.generation) return;
      if (Date.now() < due) {
        this.deadline = setTimeout(expire, due - Date.now());
        this.deadline.unref?.();
        return;
      }
      this.deadline = undefined;
      void this.sessions.sweep();
    };
    this.deadline = setTimeout(expire, delay);
    this.deadline.unref?.();
  }
}
