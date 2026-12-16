export class QueueFullError extends Error {
  constructor() {
    super('Too many pending requests');
  }
}

export class RequestAbandonedError extends Error {
  constructor() {
    super('Request abandoned');
  }
}

interface SharedTask<T> {
  key: string;
  fn: (signal: AbortSignal) => Promise<T>;
  controller: AbortController;
  waiters: number;
  started: boolean;
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

/**
 * Runs expensive, on-demand work for API requests without letting it pile up:
 *  - at most `concurrency` tasks run at once, and at most `maxPending` wait;
 *    beyond that, run() rejects with QueueFullError
 *  - concurrent requests for the same key share one task
 *  - when every request waiting on a task has gone away, the task is dropped from
 *    the queue, or its signal is aborted if it already started
 *
 * An aborted task keeps its slot until it actually stops, so the number of
 * running tasks never exceeds `concurrency`.
 */
export class SharedTaskQueue<T> {
  private tasks = new Map<string, SharedTask<T>>();
  private pending: SharedTask<T>[] = [];
  private active = 0;

  constructor(private readonly concurrency: number, private readonly maxPending: number) { }

  public get activeCount(): number {
    return this.active;
  }

  public get pendingCount(): number {
    return this.pending.length;
  }

  public run(key: string, fn: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(new RequestAbandonedError());
    }

    let task = this.tasks.get(key);
    if (!task) {
      if (this.active >= this.concurrency && this.pending.length >= this.maxPending) {
        return Promise.reject(new QueueFullError());
      }
      task = this.createTask(key, fn);
      this.tasks.set(key, task);
      this.pending.push(task);
      this.startNext();
    }

    return this.waitFor(task, signal);
  }

  private createTask(key: string, fn: (signal: AbortSignal) => Promise<T>): SharedTask<T> {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // an abandoned task may fail with nobody left to handle it
    promise.catch(() => undefined);
    return { key, fn, controller: new AbortController(), waiters: 0, started: false, promise, resolve, reject };
  }

  private waitFor(task: SharedTask<T>, signal?: AbortSignal): Promise<T> {
    task.waiters++;
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        reject(new RequestAbandonedError());
        task.waiters--;
        if (task.waiters === 0) {
          this.abandon(task);
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      task.promise.then(resolve, reject).finally(() => {
        signal?.removeEventListener('abort', onAbort);
      });
    });
  }

  private abandon(task: SharedTask<T>): void {
    this.forget(task);
    if (!task.started) {
      this.pending.splice(this.pending.indexOf(task), 1);
    }
    task.controller.abort();
  }

  private forget(task: SharedTask<T>): void {
    // a new task may already have taken over the key of an abandoned one
    if (this.tasks.get(task.key) === task) {
      this.tasks.delete(task.key);
    }
  }

  private startNext(): void {
    while (this.active < this.concurrency && this.pending.length > 0) {
      const task = this.pending.shift() as SharedTask<T>;
      task.started = true;
      this.active++;
      void this.execute(task);
    }
  }

  /** @asyncSafe */
  private async execute(task: SharedTask<T>): Promise<void> {
    try {
      task.resolve(await task.fn(task.controller.signal));
    } catch (e) {
      task.reject(e);
    } finally {
      this.active--;
      this.forget(task);
      this.startNext();
    }
  }
}
