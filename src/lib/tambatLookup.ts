// Find Tambat links for BCH addresses on Nostr relays and check them in this browser (src/lib/tambat.ts holds the checks).
// Three relay rounds for any number of addresses: the events that claim them (`#i`), the newest event of each author who
// claimed one (a newer event without the claim revokes it), and those authors' profiles (a name is shown only for a key
// that passes), asked for while any on-chain proofs are read. Proof transactions come from the chain through a mainnet
// provider of their own (Electrum, else the /api/chain proxy); a chain server can't forge one, because every transaction
// is checked against its txid and the proof transaction is run through the BCH virtual machine.
//
// Relays can send anything, and anyone can publish events that name an address. Nothing a relay sends can make a key
// show as linked when it isn't: each relay is asked on its own (so one relay's answer can't stand in for another's),
// events are checked here and only the ones that matter, and each author's events are looked at apart from everyone
// else's. A look-up that had to stop short (a full page, more than it checks, no relay finishing in time) never says
// "not linked", and says "linked" only for a link it checked to the end against the newest events the answering relays
// hold. What relays leave out is another matter: a revocation that none of them returns isn't seen.
import { AbstractSimplePool } from 'nostr-tools/abstract-pool';
import type { AbstractRelay, Subscription } from 'nostr-tools/abstract-relay';
import type { Filter } from 'nostr-tools/filter';
import { binToHex, decodeTransaction, hashTransaction, hexToBin } from '@bitauth/libauth';
import type { NetworkProvider } from 'cashscript';
import { createProvider } from './providers';
import { TAMBAT_RELAYS } from './config';
import {
  checkClaims,
  claimSpellings,
  claimsOf,
  eventValid,
  isEventShape,
  linkVerdict,
  LINK_KIND,
  mainnetP2pkh,
  MAX_EVENTS_PER_AUTHOR,
  MAX_PROOF_INPUTS,
  newestValid,
  profileName,
  proofTxids,
  targetClaim,
  type ClaimsCheck,
  type Event,
  type TxEvidence,
} from './tambat';

export type Identity =
  /** The key behind this address signed for this Nostr key, and the link is still the key's newest. */
  | { state: 'linked'; npub: string; pubkey: string; name?: string; proof: 'message' | 'tx' }
  /**
   * Couldn't be checked to the end: a proof transaction wasn't read, relays sent more than a look-up checks, or no relay
   * finished answering in time.
   */
  | { state: 'unchecked' }
  | { state: 'not_linked' }
  /** No relay could be reached, so nothing was checked either way. */
  | { state: 'unreachable' };

/**
 * Asks relays for events matching `filter`. Must not reject: resolves with what arrived, how many relays were reached,
 * how many of them finished answering in time (`answered`; left out, every relay reached counts), and `full` when some
 * relay sent as many events as the filter's limit (so it may have left some out).
 */
export type RelayQuery = (filter: Filter) => Promise<{ events: unknown[]; reached: number; answered?: number; full?: boolean }>;
/** Raw hex of a mainnet transaction, or null when it can't be read. Must not reject. */
export type TxReader = (txid: string) => Promise<string | null>;

// Bounds on the work relays can cause. Past any of them the answer is never "not linked".
/** Claim checks in the first round (each at most one BCH signature recovery, see `targetClaim`). */
export const MAX_CHECKS = 2000;
/** Authors followed for one address: a key is in a handful of genuine links, the rest is relay spam. */
export const MAX_AUTHORS_PER_ADDRESS = 10;
/** Proof transactions read per look-up, and per event. */
export const MAX_PROOF_TXS = 6;
export const MAX_TXS_PER_EVENT = 2;

/**
 * What one look-up may cost: claim checks in the first round, events asked of each relay for it, and proof transactions
 * read (each with every transaction it spends, so at most `proofInputs` of those).
 */
export interface LookupBudget {
  checks: number;
  events: number;
  proofTxs: number;
  proofInputs: number;
}
/** A pledge's page: the staker's address, checked as far as Tambat's own links need. */
export const PAGE_BUDGET: LookupBudget = { checks: MAX_CHECKS, events: 500, proofTxs: MAX_PROOF_TXS, proofInputs: MAX_PROOF_INPUTS };
/**
 * One wall card. The wall looks up each of its newest WALL_BADGES_MAX cards with badges on (src/lib/wall.ts) on its own,
 * so this is one look-up's budget shared out between them: the wall's claim checks, events and proof reads together stay
 * within one look-up at PAGE_BUDGET, as when one look-up checked every card (test/tambat-lookup.test.ts checks the sums),
 * and one staker's relay spam or proof transactions use up only their own card's share. Two proof transactions
 * (MAX_TXS_PER_EVENT), because every claim in an author's newest event must pass: one genuine author proving two
 * addresses on chain needs both read. Two coins each keeps the wall's reads within one look-up's. A link a card can't
 * finish shows as not fully checked on it; the pledge's page reads more.
 */
export const WALL_BUDGET: LookupBudget = { checks: 100, events: 25, proofTxs: 2, proofInputs: 2 };

interface RelayAnswer {
  events: unknown[];
  /** The relay sent as many events as the filter's limit, so it may have left some out. */
  full: boolean;
  /** The relay said it had sent everything it holds (EOSE) in time. */
  answered: boolean;
  /** This query got a connection to the relay. */
  connected: boolean;
}

/**
 * One relay's answer to `filter`, in arrival order. Stops at the filter's limit and says so (`full`): a relay that hits
 * its own limit may have left events out, and nothing more than the limit is kept. A relay hasn't `answered` when it
 * doesn't say it's done (EOSE) within `timeoutMs`, refuses the request (CLOSED), or drops the connection first. The
 * request goes to the relay itself, not through the pool's subscribe: the pool reports a refusal or a dropped connection
 * as an end of stored events too (and one that ran out of time), which would count a relay that never answered.
 */
async function askRelay(pool: AbstractSimplePool, relay: string, filter: Filter, timeoutMs: number): Promise<RelayAnswer> {
  const cap = filter.limit ?? Number.POSITIVE_INFINITY;
  let conn: AbstractRelay;
  try {
    conn = await pool.ensureRelay(relay, { connectionTimeout: timeoutMs });
  } catch {
    return { events: [], full: false, answered: false, connected: false };
  }
  return new Promise((resolve) => {
    const events: unknown[] = [];
    let sub: Subscription | undefined;
    let ended = false; // the relay, or the connection going away, closed the subscription
    let done = false;
    const finish = (answered: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      if (sub && !ended) sub.close();
      resolve({ events, full: events.length >= cap, answered, connected: true });
    };
    const deadline = setTimeout(() => finish(false), timeoutMs);
    try {
      sub = conn.subscribe([filter], {
        // Later than `deadline`, so an end of stored events before it came from the relay itself.
        eoseTimeout: timeoutMs + 1000,
        onevent: (e) => {
          if (done) return;
          events.push(e);
          if (events.length >= cap) finish(true);
        },
        oneose: () => finish(true),
        // Closed before saying it was done: refused, or the connection went away.
        onclose: () => {
          ended = true;
          finish(false);
        },
      });
    } catch {
      finish(false); // the connection went away between connecting and asking
    }
  });
}

/**
 * One relay pool: a look-up's rounds, and the look-ups that run together (src/lib/identityLookups.ts), reuse its
 * connections. `reached` and `answered` count the relays of each query on its own. `close` when done.
 */
export function relayPool(relays: string[] = TAMBAT_RELAYS, timeoutMs = 4000, socket: typeof WebSocket = globalThis.WebSocket): { query: RelayQuery; close: () => void } {
  const pool = new AbstractSimplePool({
    // Events are checked here, and only the ones that matter: a pool that checked each one a relay sends would let that
    // relay keep the browser busy. Each relay is asked on its own (`askRelay`), because the pool drops an event whose id
    // it has already seen in the same request: unchecked, a forged copy from one relay would hide the real one from another.
    verifyEvent: () => true,
    websocketImplementation: socket,
    // A relay that accepts the connection but never answers must not hold the look-up past its timeout.
    maxWaitForConnection: timeoutMs,
  });
  return {
    query: async (filter) => {
      const answers = await Promise.all(
        relays.map((r) =>
          askRelay(pool, r, filter, timeoutMs).catch((): RelayAnswer => ({ events: [], full: false, answered: false, connected: false })),
        ),
      );
      return {
        events: answers.flatMap((a) => a.events),
        reached: answers.filter((a) => a.connected).length,
        answered: answers.filter((a) => a.answered).length,
        full: answers.some((a) => a.full),
      };
    },
    close: () => pool.destroy(),
  };
}

let chain: NetworkProvider | null = null;
/** Mainnet transactions, through a provider of their own: a failed read here mustn't send the app's own chain access to its fallback. */
export const chainTxReader: TxReader = async (txid) => {
  try {
    chain ??= createProvider('mainnet');
    const hex = await chain.getRawTransaction(txid);
    return typeof hex === 'string' && hex ? hex : null;
  } catch {
    return null;
  }
};

/** Raw hex that really is transaction `txid` (a server that answers with anything else is treated as not answering). */
async function readExact(readTx: TxReader, txid: string): Promise<string | null> {
  const raw = (await readTx(txid))?.toLowerCase();
  return raw && /^(?:[0-9a-f]{2})+$/.test(raw) && hashTransaction(hexToBin(raw)) === txid ? raw : null;
}

/**
 * Each proof transaction with every transaction it spends. A proof whose reads fail, or come back as some other
 * transaction, or that spends more than `maxInputs`, is left out, so its link shows as unchecked rather than failed.
 */
export async function readEvidence(txids: string[], readTx: TxReader, maxInputs = MAX_PROOF_INPUTS): Promise<Record<string, TxEvidence>> {
  const out: Record<string, TxEvidence> = {};
  await Promise.all(
    txids.map(async (txid) => {
      const raw = await readExact(readTx, txid);
      if (!raw) return;
      const tx = decodeTransaction(hexToBin(raw));
      if (typeof tx === 'string' || tx.inputs.length > maxInputs) return;
      const ids = [...new Set(tx.inputs.map((i) => binToHex(i.outpointTransactionHash)))];
      const sources = await Promise.all(ids.map((id) => readExact(readTx, id)));
      if (sources.some((s) => !s)) return;
      out[txid] = { raw, sources: Object.fromEntries(ids.map((id, k) => [id, sources[k]!])) };
    }),
  );
  return out;
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Identity of each address (any network; P2PKH only), checked in this browser. Keys are the addresses as given.
 * Never rejects: a failed relay round reads as no events, no relay reached at all gives `unreachable`, and relays that
 * never finish answering give `unchecked`. `budget` bounds the work (PAGE_BUDGET, or WALL_BUDGET for a wall card).
 */
export async function lookupIdentities(
  addresses: string[],
  deps: { query: RelayQuery; readTx: TxReader },
  budget: LookupBudget = PAGE_BUDGET,
): Promise<Map<string, Identity>> {
  const out = new Map<string, Identity>();
  const targets = new Map<string, Uint8Array>();
  const spellings = new Set<string>();
  for (const a of new Set(addresses)) {
    const m = mainnetP2pkh(a);
    if (!m) {
      out.set(a, { state: 'not_linked' });
      continue;
    }
    targets.set(a, m.payload);
    for (const s of claimSpellings(m.address)) spellings.add(s);
  }
  if (!targets.size) return out;

  const found = await deps.query({ kinds: [LINK_KIND], '#i': [...spellings], limit: budget.events });
  if (found.reached === 0) {
    for (const a of targets.keys()) out.set(a, { state: 'unreachable' });
    return out;
  }

  // Round 1: candidate links for each address. Cheapest check first, the BCH signature for that address (spam fails
  // it), then the event's own signature.
  const candidates = new Map<string, Array<{ e: Event; tx: boolean }>>([...targets.keys()].map((a) => [a, []]));
  const seen = new Set<string>();
  let checks = 0;
  // A relay that sent a full page may have left the real link out, and so may relays that never finished answering: then
  // "not linked" can't be said. (When some relays finish, their answer stands, so one slow relay doesn't hold back the rest.)
  let stoppedShort = !!found.full || (found.answered ?? found.reached) === 0;
  for (const e of found.events) {
    if (!isEventShape(e) || e.kind !== LINK_KIND || seen.has(`${e.id}:${e.sig}`)) continue;
    seen.add(`${e.id}:${e.sig}`);
    let valid: boolean | undefined;
    for (const [a, payload] of targets) {
      if (++checks > budget.checks) break;
      const form = targetClaim(e, payload);
      if (!form || !(valid ??= eventValid(e))) continue;
      candidates.get(a)!.push({ e, tx: form === 'tx' });
    }
    if (checks > budget.checks) {
      stoppedShort = true;
      break;
    }
  }
  // Authors whose signed message checked out come first, then those resting on a transaction not read yet. Each address
  // follows its own few, so a key linked to many Nostr keys can't crowd out another address on the page.
  const followed = new Map<string, string[]>();
  const crowded = new Set<string>();
  for (const [a, list] of candidates) {
    const authors = [...new Set([...list].sort((x, y) => Number(x.tx) - Number(y.tx)).map((c) => c.e.pubkey))];
    if (authors.length > MAX_AUTHORS_PER_ADDRESS) crowded.add(a);
    followed.set(a, authors.slice(0, MAX_AUTHORS_PER_ADDRESS));
  }
  const claimants = [...new Set([...followed.values()].flat())];

  // Round 2: each claimant's newest event decides (a newer one without the claim revokes it). Events are sorted by
  // author before anything is looked at, so one author's flood can't push out another author's revocation.
  const latest: Awaited<ReturnType<RelayQuery>> = claimants.length
    ? await deps.query({ kinds: [LINK_KIND], authors: claimants, limit: claimants.length * MAX_EVENTS_PER_AUTHOR })
    : { events: [], reached: found.reached };
  // A relay keeps only an author's newest kind 10011 event, so a full page here means something unusual: a revocation
  // may be among what was left out, so no link from this round is called "linked". The same goes when no relay finished
  // answering this round.
  const revocationsCut = !!latest.full || (latest.answered ?? latest.reached) === 0;
  const byAuthor = new Map<string, unknown[]>(claimants.map((pk) => [pk, []]));
  for (const e of [...[...candidates.values()].flat().map((c) => c.e), ...latest.events]) {
    const pk = (e as { pubkey?: unknown } | null)?.pubkey;
    if (typeof pk === 'string') byAuthor.get(pk)?.push(e);
  }
  const newest = new Map(claimants.map((pk) => [pk, newestValid(byAuthor.get(pk)!, pk, LINK_KIND)]));

  // Profiles are asked for while the chain is read; only those of keys that pass are used.
  const known = claimants.filter((pk) => newest.get(pk));
  const profiles = known.length ? deps.query({ kinds: [0], authors: known, limit: known.length * MAX_EVENTS_PER_AUTHOR }) : null;
  // Read the chain only for proofs in newest events that still claim one of the addresses, in the authors' order.
  const payloads = [...targets.values()];
  const txids = new Set<string>();
  for (const pk of claimants) {
    const e = newest.get(pk);
    if (!e || !(claimsOf(e) ?? []).some((c) => c.payload && payloads.some((p) => sameBytes(p, c.payload!)))) continue;
    for (const t of proofTxids(e).slice(0, MAX_TXS_PER_EVENT)) txids.add(t);
  }
  const txs = txids.size ? await readEvidence([...txids].slice(0, budget.proofTxs), deps.readTx, budget.proofInputs) : {};

  const checked = new Map<string, ClaimsCheck>();
  for (const [a, payload] of targets) {
    let best: { npub: string; pubkey: string; createdAt: number; proof: 'message' | 'tx' } | null = null;
    let unsure = stoppedShort || crowded.has(a);
    for (const pk of followed.get(a)!) {
      const e = newest.get(pk);
      if (e === undefined) unsure = true; // its newest events were all forged, and there were more than a look-up checks
      if (!e) continue;
      if (!checked.has(pk)) checked.set(pk, checkClaims(e, txs));
      const r = linkVerdict(payload, e, checked.get(pk)!);
      if (r.ok) {
        if (!best || r.createdAt > best.createdAt) best = r;
      } else if (r.why === 'tx_unread') unsure = true;
    }
    if (best && revocationsCut) out.set(a, { state: 'unchecked' });
    else out.set(a, best ? { state: 'linked', npub: best.npub, pubkey: best.pubkey, proof: best.proof } : { state: unsure ? 'unchecked' : 'not_linked' });
  }

  // Always waited for, so no request is still out when the caller closes the pool.
  const named = profiles ? await profiles : null;
  if (named && [...out.values()].some((i) => i.state === 'linked')) {
    const { events } = named;
    for (const [a, i] of out) {
      if (i.state !== 'linked') continue;
      const name = profileName(events, i.pubkey);
      if (name) out.set(a, { ...i, name });
    }
  }
  return out;
}
