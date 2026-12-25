// Orvlet in-repo replacement for the semaphore package (specs/release-provenance-sbom.md, "In-repo
// replacements"): a counting semaphore. `take([n], task)` runs `task` once `n` units are free,
// strictly in arrival order; `leave([n])` returns units and starts the waiting tasks that now fit.
"use strict";

function createSemaphore(capacity) {
  const limit = capacity === undefined ? 1 : Number(capacity);
  if (!Number.isInteger(limit) || limit < 1)
    throw new RangeError("semaphore capacity must be a positive integer");
  const queue = [];
  const semaphore = {
    capacity: limit,
    current: 0,
    queue,
    available(n) {
      const units = n === undefined ? 1 : n;
      return semaphore.current + units <= semaphore.capacity;
    },
    take(n, task) {
      const units = typeof n === "function" ? 1 : n;
      const run = typeof n === "function" ? n : task;
      if (typeof run !== "function") throw new TypeError("semaphore.take needs a task function");
      if (!Number.isInteger(units) || units < 1 || units > semaphore.capacity)
        throw new RangeError("semaphore.take units must be between 1 and the capacity");
      if (queue.length === 0 && semaphore.available(units)) {
        semaphore.current += units;
        run(semaphore.leave);
        return;
      }
      queue.push({ units, run });
    },
    leave(n) {
      const units = n === undefined ? 1 : n;
      if (!Number.isInteger(units) || units < 1)
        throw new RangeError("semaphore.leave units must be a positive integer");
      if (units > semaphore.current) throw new Error("semaphore.leave called more times than take");
      semaphore.current -= units;
      while (queue.length > 0 && semaphore.available(queue[0].units)) {
        const next = queue.shift();
        semaphore.current += next.units;
        next.run(semaphore.leave);
      }
    },
  };
  return semaphore;
}

module.exports = createSemaphore;
