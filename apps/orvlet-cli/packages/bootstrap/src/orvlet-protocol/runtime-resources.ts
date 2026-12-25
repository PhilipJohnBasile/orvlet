import type { OrvletApp } from "../app/types.js";
import type { OrvletProtocolAgentDependencies } from "./server-types.js";

/** Holds app resources rather than business sessions; the temporary workspace app and not-yet-registered app are also owned here. */
export class ProtocolRuntimeResources {
  private stopping = false;
  private readonly apps = new Set<OrvletApp>();
  private closePromise?: Promise<void>;

  constructor(private readonly factory: OrvletProtocolAgentDependencies["createOrvletApp"]) {}

  readonly create: OrvletProtocolAgentDependencies["createOrvletApp"] = async (options) => {
    this.assertServing();
    const app = await this.factory(options);
    const originalClose = app.close?.bind(app);
    let closing: Promise<void> | undefined;
    app.close = () => {
      closing ??= Promise.resolve().then(async () => {
        try {
          await originalClose?.();
        } finally {
          this.apps.delete(app);
        }
      });
      return closing;
    };
    this.apps.add(app);
    if (this.stopping) {
      // Create before EOF begins; after EOF returns, the session cannot be reused, and we cannot lose resources.
      await this.stopApp(app);
      this.assertServing();
    }
    return app;
  };

  assertServing(): void {
    if (this.stopping) throw new Error("Orvlet Protocol runtime is stopping");
  }

  close(): Promise<void> {
    this.stopping = true;
    this.closePromise ??= Promise.resolve().then(async () => {
      const results = await Promise.allSettled([...this.apps].map((app) => this.stopApp(app)));
      const errors = results
        .filter((result) => result.status === "rejected")
        .map((result) => result.reason);
      if (errors.length) throw new AggregateError(errors, "Protocol apps shutdown failed");
    });
    return this.closePromise;
  }

  private async stopApp(app: OrvletApp): Promise<void> {
    try {
      app.runtime.beginShutdown();
      app.runtime.stopActiveForegroundExecution?.({
        reason: "Protocol runtime stopping",
        origin: "system",
      });
    } finally {
      await app.close?.();
    }
  }
}
