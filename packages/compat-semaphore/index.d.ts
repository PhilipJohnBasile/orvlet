declare namespace createSemaphore {
  interface Semaphore {
    readonly capacity: number;
    current: number;
    available(n?: number): boolean;
    take(task: (leave: (n?: number) => void) => void): void;
    take(n: number, task: (leave: (n?: number) => void) => void): void;
    leave(n?: number): void;
  }
}
declare function createSemaphore(capacity?: number): createSemaphore.Semaphore;
export = createSemaphore;
