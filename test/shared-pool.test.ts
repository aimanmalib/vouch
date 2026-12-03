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

  it('closes the resource after the last task, even one that fails, and opens a new one for later tasks', async () => {
    const c = counting();
    const run = sharedRunner(c.open, 3);
    await expect(run(async () => Promise.reject(new Error('relay gone')))).rejects.toThrow('relay gone');
    expect(c.log).toEqual(['open 1', 'close 1']);
    expect(await run(async (r) => r.id)).toBe(2);
    expect(c.log).toEqual(['open 1', 'close 1', 'open 2', 'close 2']);
  });
});
