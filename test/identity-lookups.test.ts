// identityLookups: the cache and queue behind every identity badge in a tab (src/lib/identityLookups.ts).
import { describe, it, expect } from 'vitest';
import { identityLookups, CACHE_MS, type Checker } from '@/lib/identityLookups';
import type { Identity, LookupBudget } from '@/lib/tambatLookup';

const PAGE: LookupBudget = { checks: 2000, events: 500, proofTxs: 6, proofInputs: 20 };
const WALL: LookupBudget = { checks: 100, events: 25, proofTxs: 1, proofInputs: 5 };
const tick = () => new Promise((r) => setTimeout(r, 0));

async function until(ok: () => boolean) {
  for (let i = 0; i < 100 && !ok(); i++) await tick();
  expect(ok()).toBe(true);
}

/** A checker whose look-ups wait until released: what each was asked, with which budget, how many ran at once, the pools. */
function fakeChecker() {
  const calls: Array<{ addresses: string[]; budget: LookupBudget; release: () => void }> = [];
  const log: string[] = [];
  let running = 0;
  let most = 0;
  let pools = 0;
  const checker: Checker = {
    async lookupIdentities(addresses, _deps, budget) {
      most = Math.max(most, ++running);
      await new Promise<void>((release) => calls.push({ addresses, budget, release }));
      running--;
      return new Map<string, Identity>(addresses.map((a) => [a, { state: 'not_linked' }]));
    },
    relayPool() {
      const id = ++pools;
      log.push(`open ${id}`);
      return { query: async () => ({ events: [], reached: 1 }), close: () => void log.push(`close ${id}`) };
    },
    chainTxReader: async () => null,
    PAGE_BUDGET: PAGE,
    WALL_BUDGET: WALL,
  };
  return { checker, calls, log, most: () => most };
}

describe('identityLookups', () => {
  it('runs at most four look-ups at once, in the order asked, all through one relay pool, closed after the last', async () => {
    const f = fakeChecker();
    const lookup = identityLookups(async () => f.checker);
    const all = ['a', 'b', 'c', 'd', 'e', 'f'].map((a) => lookup([a], 'wall'));
    await until(() => f.calls.length === 4);
    await tick();
    expect(f.calls.map((c) => c.addresses[0])).toEqual(['a', 'b', 'c', 'd']);
    for (let i = 0; i < 6; i++) {
      await until(() => f.calls.length > i);
      f.calls[i].release();
    }
    await Promise.all(all);
    expect(f.calls.map((c) => c.addresses[0])).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(f.most()).toBe(4);
    expect(f.log).toEqual(['open 1', 'close 1']);
  });

  it('checks a wall card with WALL_BUDGET and a pledge’s page with PAGE_BUDGET, cached apart', async () => {
    const f = fakeChecker();
    const lookup = identityLookups(async () => f.checker);
    const wall = lookup(['a'], 'wall');
    const page = lookup(['a'], 'page');
    await until(() => f.calls.length === 2);
    expect(f.calls[0].budget).toBe(WALL);
    expect(f.calls[1].budget).toBe(PAGE);
    f.calls.forEach((c) => c.release());
    await Promise.all([wall, page]);
  });

  it('shares one look-up between callers, and reuses it for CACHE_MS after it finished (not after it was asked)', async () => {
    const f = fakeChecker();
    let t = 1_000;
    const lookup = identityLookups(async () => f.checker, 4, () => t);
    const x = lookup(['a'], 'page');
    const y = lookup(['a'], 'page');
    await until(() => f.calls.length === 1);
    t = 50_000; // a long wait for relays doesn't count against the cache
    f.calls[0].release();
    expect(await x).toBe(await y);
    t = 50_000 + CACHE_MS - 1;
    await lookup(['a'], 'page');
    expect(f.calls.length).toBe(1);
    t = 50_000 + CACHE_MS;
    const z = lookup(['a'], 'page');
    await until(() => f.calls.length === 2);
    f.calls[1].release();
    expect((await z)?.get('a')).toEqual({ state: 'not_linked' });
  });

  it('a queued look-up nobody waits for any more leaves the queue; one that started finishes and stays cached', async () => {
    const f = fakeChecker();
    const lookup = identityLookups(async () => f.checker);
    const wall = new AbortController();
    const started = ['a', 'b', 'c', 'd'].map((a) => lookup([a], 'wall', wall.signal));
    const queued = lookup(['e'], 'wall', wall.signal);
    await until(() => f.calls.length === 4);
    wall.abort(); // the wall went away (or switched network) before `e` got a turn
    f.calls.forEach((c) => c.release());
    expect(await queued).toBeNull();
    await Promise.all(started);
    await tick();
    expect(f.calls.map((c) => c.addresses[0])).toEqual(['a', 'b', 'c', 'd']);
    // The next page reuses what finished, and starts afresh what left the queue.
    expect((await lookup(['a'], 'wall'))?.get('a')).toEqual({ state: 'not_linked' });
    expect(f.calls.length).toBe(4);
    const e = lookup(['e'], 'wall');
    await until(() => f.calls.length === 5);
    f.calls[4].release();
    expect((await e)?.get('e')).toEqual({ state: 'not_linked' });
  });

  it('a look-up two callers share still runs when only one of them leaves', async () => {
    const f = fakeChecker();
    const lookup = identityLookups(async () => f.checker, 1);
    const busy = lookup(['x'], 'page'); // holds the only slot
    const one = new AbortController();
    const two = new AbortController();
    const first = lookup(['a'], 'wall', one.signal);
    const second = lookup(['a'], 'wall', two.signal);
    await until(() => f.calls.length === 1);
    one.abort();
    f.calls[0].release();
    await busy;
    await until(() => f.calls.length === 2);
    expect(f.calls[1].addresses).toEqual(['a']);
    f.calls[1].release();
    expect((await second)?.get('a')).toEqual({ state: 'not_linked' });
    expect(await first).toBe(await second);
  });

  it('a look-up whose callers all leave before its turn never runs', async () => {
    const f = fakeChecker();
    const lookup = identityLookups(async () => f.checker, 1);
    const busy = lookup(['x'], 'page'); // holds the only slot
    const one = new AbortController();
    const two = new AbortController();
    const first = lookup(['a'], 'wall', one.signal);
    const second = lookup(['a'], 'wall', two.signal);
    await until(() => f.calls.length === 1);
    one.abort();
    two.abort();
    f.calls[0].release();
    await busy;
    expect(await first).toBeNull();
    expect(await second).toBeNull();
    await tick();
    expect(f.calls.map((c) => c.addresses)).toEqual([['x']]);
  });

  it('leaving while the checking code is still loading runs nothing', async () => {
    const f = fakeChecker();
    let loaded!: (c: Checker) => void;
    const lookup = identityLookups(() => new Promise<Checker>((ok) => (loaded = ok)));
    const leave = new AbortController();
    const result = lookup(['a'], 'wall', leave.signal);
    leave.abort();
    loaded(f.checker);
    expect(await result).toBeNull();
    await tick();
    expect(f.calls.length).toBe(0);
    expect(f.log).toEqual([]);
  });

  it('a caller whose page has already gone gets nothing and starts nothing', async () => {
    const f = fakeChecker();
    const lookup = identityLookups(async () => f.checker);
    const gone = new AbortController();
    gone.abort();
    expect(await lookup(['a'], 'wall', gone.signal)).toBeNull();
    await tick();
    expect(f.calls.length).toBe(0);
  });

  it('when the checking code can’t load, the badge says the relays couldn’t be reached', async () => {
    const lookup = identityLookups(() => Promise.reject(new Error('chunk failed to load')));
    expect((await lookup(['a'], 'page'))?.get('a')).toEqual({ state: 'unreachable' });
  });
});
