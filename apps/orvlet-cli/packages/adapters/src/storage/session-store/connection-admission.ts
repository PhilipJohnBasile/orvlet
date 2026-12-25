

/** Resource admission for this existing connection; it does not own task or command state. */
export class SessionConnectionAdmission {
  private ordinaryOperations = 0;
  private forkExclusive = false;

  run<T>(operation: () => T, exclusive = false): T {
    if (this.forkExclusive || (exclusive && this.ordinaryOperations !== 0)) {
      throw new Error("Session storage connection is busy; retry after the current operation settles.");
    }
    this.ordinaryOperations++;
    if (exclusive) this.forkExclusive = true;
    const release = () => {
      this.ordinaryOperations--;
      if (exclusive) this.forkExclusive = false;
    };
    try {
      const result = operation();
      if (result instanceof Promise) return result.finally(release) as T;
      release();
      return result;
    } catch (error) {
      release();
      throw error;
    }
  }

  /** Previously acquired journal handles participate in the same connection admission. */
  guardPort<T extends object>(port: T): T {
    const methods = new Map<PropertyKey, { original: unknown; guarded: (...args: unknown[]) => unknown }>();
    return new Proxy(port, {
      get: (target, property, receiver) => {
        const value: unknown = Reflect.get(target, property, receiver);
        if (typeof value !== "function") return value;
        const cached = methods.get(property);
        if (cached?.original === value) return cached.guarded;
        const guarded = (...args: unknown[]) => this.run(() => Reflect.apply(value, target, args));
        methods.set(property, { original: value, guarded });
        return guarded;
      },
    });
  }
}
