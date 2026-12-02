/** A counting semaphore for work that must not run too many times at once in one process. */
export interface Semaphore {
  /** Runs `fn` once a permit is free, and frees it when `fn` settles. */
  run<T>(fn: () => Promise<T>): Promise<T>;
  /** Callers waiting for a permit. */
  readonly waiting: number;
}

export function createSemaphore(permits: number): Semaphore {
  let available = permits;
  const waiters: (() => void)[] = [];
  function release(): void {
    const next = waiters.shift();
    if (next) next();
    else available++;
  }
  return {
    async run<T>(fn: () => Promise<T>): Promise<T> {
      if (available > 0) available--;
      else await new Promise<void>((resolve) => waiters.push(resolve));
      try {
        return await fn();
      } finally {
        release();
      }
    },
    get waiting() {
      return waiters.length;
    },
  };
}
