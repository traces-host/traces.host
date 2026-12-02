/** Maps `items` with at most `concurrency` calls in flight. Preserves order. */
export async function mapPool<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(concurrency, items.length)) },
    async () => {
      while (true) {
        const i = next++;
        if (i >= items.length) return;
        out[i] = await fn(items[i]!, i);
      }
    },
  );
  await Promise.all(workers);
  return out;
}

/** A tiny FIFO task queue with a fixed number of workers (used for lazy summaries). */
export class TaskQueue {
  #queue: (() => Promise<void>)[] = [];
  #running = 0;
  constructor(private readonly concurrency: number) {}

  push(task: () => Promise<void>): void {
    this.#queue.push(task);
    this.#drain();
  }

  get pending(): number {
    return this.#queue.length + this.#running;
  }

  clear(): void {
    this.#queue = [];
  }

  #drain(): void {
    while (this.#running < this.concurrency && this.#queue.length > 0) {
      const task = this.#queue.shift()!;
      this.#running++;
      task()
        .catch(() => {})
        .finally(() => {
          this.#running--;
          this.#drain();
        });
    }
  }
}
