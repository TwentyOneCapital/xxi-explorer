import { QueueFullError, RequestAbandonedError, SharedTaskQueue } from '../../utils/shared-task-queue';

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

// a task that finishes only when told to, and records the signal it was given
function manualTask(): { fn: jest.Mock; finish: (value: string) => void; fail: (e: Error) => void; signal: () => AbortSignal } {
  let finish!: (value: string) => void;
  let fail!: (e: Error) => void;
  const promise = new Promise<string>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  const fn = jest.fn((_signal: AbortSignal) => promise);
  return { fn, finish, fail, signal: () => fn.mock.calls[0][0] };
}

describe('SharedTaskQueue', () => {
  test('never runs more than the limit, and starts waiting tasks in order', async () => {
    const queue = new SharedTaskQueue<string>(2, 5);
    const tasks = [manualTask(), manualTask(), manualTask(), manualTask()];
    const results = tasks.map((t, i) => queue.run(`k${i}`, t.fn));
    expect(queue.activeCount).toBe(2);
    expect(queue.pendingCount).toBe(2);
    expect(tasks[2].fn).not.toHaveBeenCalled();

    tasks[0].finish('a');
    await expect(results[0]).resolves.toBe('a');
    await tick();
    expect(tasks[2].fn).toHaveBeenCalledTimes(1);
    expect(tasks[3].fn).not.toHaveBeenCalled();
    expect(queue.activeCount).toBe(2);

    tasks.slice(1).forEach((t) => t.finish('x'));
    await Promise.all(results);
    await tick();
    expect(queue.activeCount).toBe(0);
  });

  test('rejects when the queue is full, and accepts again once there is room', async () => {
    const queue = new SharedTaskQueue<string>(1, 1);
    const [a, b, c] = [manualTask(), manualTask(), manualTask()];
    const first = queue.run('a', a.fn);
    const second = queue.run('b', b.fn);
    await expect(queue.run('c', c.fn)).rejects.toBeInstanceOf(QueueFullError);
    expect(c.fn).not.toHaveBeenCalled();

    a.finish('a');
    await first;
    await tick();
    const third = queue.run('c', c.fn);
    b.finish('b');
    c.finish('c');
    await expect(Promise.all([second, third])).resolves.toEqual(['b', 'c']);
  });

  test('requests for the same key share one task, even when the queue is full', async () => {
    const queue = new SharedTaskQueue<string>(1, 0);
    const a = manualTask();
    const other = jest.fn();
    const results = [queue.run('a', a.fn), queue.run('a', other), queue.run('a', other)];
    a.finish('shared');
    await expect(Promise.all(results)).resolves.toEqual(['shared', 'shared', 'shared']);
    expect(other).not.toHaveBeenCalled();
  });

  test('keeps running while anyone is still waiting, and aborts when the last one leaves', async () => {
    const queue = new SharedTaskQueue<string>(1, 1);
    const a = manualTask();
    const [c1, c2] = [new AbortController(), new AbortController()];
    const r1 = queue.run('a', a.fn, c1.signal);
    const r2 = queue.run('a', a.fn, c2.signal);

    c1.abort();
    await expect(r1).rejects.toBeInstanceOf(RequestAbandonedError);
    expect(a.signal().aborted).toBe(false);

    c2.abort();
    await expect(r2).rejects.toBeInstanceOf(RequestAbandonedError);
    expect(a.signal().aborted).toBe(true);
    // the slot is held until the work really stops
    expect(queue.activeCount).toBe(1);
    a.fail(new Error('aborted'));
    await tick();
    expect(queue.activeCount).toBe(0);
  });

  test('a request after an abandoned task for the same key gets a fresh task', async () => {
    const queue = new SharedTaskQueue<string>(1, 1);
    const [old, fresh] = [manualTask(), manualTask()];
    const c = new AbortController();
    const r1 = queue.run('a', old.fn, c.signal);
    c.abort();
    await expect(r1).rejects.toBeInstanceOf(RequestAbandonedError);

    const r2 = queue.run('a', fresh.fn);
    old.fail(new Error('aborted'));
    await tick();
    // finishing the old task must not forget the new one
    const r3 = queue.run('a', jest.fn());
    fresh.finish('fresh');
    await expect(Promise.all([r2, r3])).resolves.toEqual(['fresh', 'fresh']);
  });

  test('abandoned tasks that have not started never run', async () => {
    const queue = new SharedTaskQueue<string>(1, 2);
    const [a, b] = [manualTask(), manualTask()];
    const first = queue.run('a', a.fn);
    const c = new AbortController();
    const second = queue.run('b', b.fn, c.signal);
    c.abort();
    await expect(second).rejects.toBeInstanceOf(RequestAbandonedError);
    expect(queue.pendingCount).toBe(0);
    a.finish('a');
    await first;
    await tick();
    expect(b.fn).not.toHaveBeenCalled();
  });

  test('a failing task, sync or async, reports its error and frees its slot', async () => {
    const queue = new SharedTaskQueue<string>(1, 1);
    await expect(queue.run('a', () => Promise.reject(new Error('async')))).rejects.toThrow('async');
    await expect(queue.run('a', () => { throw new Error('sync'); })).rejects.toThrow('sync');
    await tick();
    expect(queue.activeCount).toBe(0);
    await expect(queue.run('a', () => Promise.resolve('ok'))).resolves.toBe('ok');
  });

  test('a request that is already gone does not start anything', async () => {
    const queue = new SharedTaskQueue<string>(1, 1);
    const c = new AbortController();
    c.abort();
    const fn = jest.fn();
    await expect(queue.run('a', fn, c.signal)).rejects.toBeInstanceOf(RequestAbandonedError);
    expect(fn).not.toHaveBeenCalled();
  });
});
