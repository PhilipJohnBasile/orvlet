// When Main forks the cron scheduler (specs/scheduled-tasks.md, "When the scheduler process starts"):
// once the local tasks database is ready and a Local Host reported that automations exist, at most once,
// and never after the app began quitting. Either fact may arrive first; repeats are ignored.
export interface CronSchedulerStartGate {
  /** The first Local Host reported its storage ready. */
  storageReady(): void;
  /** A Local Host reported that the tasks index holds at least one automation. */
  automationsPresent(): void;
  /** The app is quitting: the scheduler is no longer started. */
  close(): void;
  readonly started: boolean;
}

export function createCronSchedulerStartGate(start: () => void): CronSchedulerStartGate {
  let ready = false;
  let present = false;
  let started = false;
  let closed = false;
  const maybeStart = () => {
    if (started || closed || !ready || !present) return;
    started = true;
    start();
  };
  return {
    storageReady() {
      ready = true;
      maybeStart();
    },
    automationsPresent() {
      present = true;
      maybeStart();
    },
    close() {
      closed = true;
    },
    get started() {
      return started;
    },
  };
}
