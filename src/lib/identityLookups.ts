// Identity look-ups shared by every badge in this browser tab (src/components/IdentityBadge.tsx): a minute's cache, and a
// queue that runs MAX_LOOKUPS at a time through one relay pool (src/lib/sharedPool.ts). The checking code itself
// (src/lib/tambatLookup.ts) comes from `load`, so a page without badges never downloads it; this module only needs its types.
import type { Identity, LookupBudget, RelayQuery, TxReader } from './tambatLookup';
import { sharedRunner } from './sharedPool';

/** A finished look-up is reused for this long. */
export const CACHE_MS = 60_000;
/** Look-ups running at once. They share one relay pool, so a wall of cards shares one connection to each relay. */
export const MAX_LOOKUPS = 4;

/** What `load` gives: the parts of src/lib/tambatLookup.ts a look-up needs. */
export interface Checker {
  lookupIdentities(addresses: string[], deps: { query: RelayQuery; readTx: TxReader }, budget: LookupBudget): Promise<Map<string, Identity>>;
  relayPool(): { query: RelayQuery; close(): void };
  chainTxReader: TxReader;
  PAGE_BUDGET: LookupBudget;
  WALL_BUDGET: LookupBudget;
}

/** `page`: a pledge's own badge, checked in full. `wall`: a wall card, with WALL_BUDGET. */
export type LookupKind = 'page' | 'wall';

interface Entry {
  value: Promise<Map<string, Identity> | null>;
  /** When it finished (0 while it runs). */
  at: number;
  /** Callers still waiting for it; a caller without a signal waits for good. */
  users: number;
  started: boolean;
  stop: AbortController;
}

/**
 * `lookup(addresses, kind, signal)`: the identity of each address, or null for a look-up that nobody waited for any more
 * (every caller's `signal` aborted before it left the queue). Callers asking for the same addresses and kind share one
 * look-up. One that has started runs to the end and stays cached.
 */
export function identityLookups(load: () => Promise<Checker>, max = MAX_LOOKUPS, now: () => number = Date.now) {
  const cache = new Map<string, Entry>();
  let run: ReturnType<typeof sharedRunner<{ query: RelayQuery; close(): void }>> | null = null;

  return function lookup(addresses: string[], kind: LookupKind, signal?: AbortSignal): Promise<Map<string, Identity> | null> {
    if (signal?.aborted) return Promise.resolve(null);
    const key = `${kind}:${addresses.join(',')}`;
    let entry = cache.get(key);
    if (!entry || (entry.at && now() - entry.at >= CACHE_MS)) {
      const stop = new AbortController();
      const e: Entry = { value: Promise.resolve(null), at: 0, users: 0, started: false, stop };
      e.value = load()
        .then((c) => {
          run ??= sharedRunner(() => c.relayPool(), max);
          return run(async (relays) => {
            e.started = true;
            return c.lookupIdentities(addresses, { query: relays.query, readTx: c.chainTxReader }, kind === 'wall' ? c.WALL_BUDGET : c.PAGE_BUDGET);
          }, stop.signal);
        })
        .then(
          (map) => {
            e.at = now();
            return map;
          },
          () => {
            if (stop.signal.aborted && !e.started) return null;
            e.at = now();
            return new Map<string, Identity>(addresses.map((a) => [a, { state: 'unreachable' }]));
          },
        );
      cache.set(key, e);
      entry = e;
    }
    const e = entry;
    e.users++;
    signal?.addEventListener(
      'abort',
      () => {
        if (--e.users > 0 || e.started || e.at) return;
        // Nobody waits for it and it hasn't started: it leaves the queue, and the next caller starts afresh.
        e.stop.abort();
        if (cache.get(key) === e) cache.delete(key);
      },
      { once: true },
    );
    return e.value;
  };
}
