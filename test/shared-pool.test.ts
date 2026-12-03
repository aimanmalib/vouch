// sharedRunner: the relay pool shared by identity look-ups (src/lib/sharedPool.ts).
import { describe, it, expect } from 'vitest';
import { sharedRunner } from '@/lib/sharedPool';

function deferred() {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<void>((ok, no) => {
    resolve = ok;
    reject = no;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

function counting() {
  const log: string[] = [];
  let n = 0;
  return {
    log,
    open: () => {
      const id = ++n;
      log.push(`open ${id}`);
      return { id, close: () => log.push(`close ${id}`) };
    },
  };
}

describe('sharedRunner', () => {
  it('runs at most `max` tasks at once, the rest in the order they asked, all through one resource', async () => {
    const c = counting();
    const run = sharedRunner(c.open, 2);
    const gates = Array.from({ length: 5 }, deferred);
    let now = 0;
    let most = 0;
    const started: number[] = [];
    const used = new Set<number>();
    const all = gates.map((g, i) =>
      run(async (r) => {
        used.add(r.id);
        started.push(i);
        most = Math.max(most, ++now);
        await g.promise;
        now--;
        return i;
      }),
    );
    await tick();
    expect(started).toEqual([0, 1]);
    gates[1].resolve();
    await tick();
    expect(started).toEqual([0, 1, 2]);
    for (const g of gates) g.resolve();
    expect(await Promise.all(all)).toEqual([0, 1, 2, 3, 4]);
    expect(started).toEqual([0, 1, 2, 3, 4]);
    expect(most).toBe(2);
    expect([...used]).toEqual([1]);
    expect(c.log).toEqual(['open 1', 'close 1']);
  });

  it('a task still waiting when its signal aborts leaves the queue; one that has started runs to the end', async () => {
    const c = counting();
    const run = sharedRunner(c.open, 1);
    const first = deferred();
    const ran: string[] = [];
    const leave = new AbortController();
    const a = run(async () => {
      ran.push('a');
      await first.promise;
      return 'a';
    }, leave.signal);
    const b = run(async () => {
      ran.push('b');
      return 'b';
    }, leave.signal);
    const c3 = run(async () => {
      ran.push('c');
      return 'c';
    });
    await tick();
    leave.abort(); // `a` is running, `b` is queued
    first.resolve();
    expect(await a).toBe('a');
    await expect(b).rejects.toMatchObject({ name: 'AbortError' });
    expect(await c3).toBe('c');
    expect(ran).toEqual(['a', 'c']);
    // An already aborted signal never takes a slot.
    await expect(run(async () => 'late', leave.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(c.log).toEqual(['open 1', 'close 1']);
  });

  it('a resource that fails to close doesn’t replace the task’s result', async () => {
    const run = sharedRunner(
      () => ({
        close: () => {
          throw new Error('socket already gone');
        },
      }),
      2,
    );
    expect(await run(async () => 'kept')).toBe('kept');
    expect(await run(async () => 'again')).toBe('again');
  });

  it('closes the resource after the last task, even one that fails, and opens a new one for later tasks', async () => {
    const c = counting();
    const run = sharedRunner(c.open, 3);
    await expect(run(async () => Promise.reject(new Error('relay gone')))).rejects.toThrow('relay gone');
    expect(c.log).toEqual(['open 1', 'close 1']);
    expect(await run(async (r) => r.id)).toBe(2);
    expect(c.log).toEqual(['open 1', 'close 1', 'open 2', 'close 2']);
  });
});
