// Find Tambat links for BCH addresses on Nostr relays and check them in this browser (src/lib/tambat.ts holds the checks).
// Three relay rounds for any number of addresses: the events that claim them (`#i`), the newest event of each author who
// claimed one (a newer event without the claim revokes it), and those authors' profiles (a name is shown only for a key
// that passes), asked for while any on-chain proofs are read. Proof transactions come from the chain through the app's
// usual provider (Electrum, else the /api/chain proxy); a chain server can't forge one, because every transaction is
// checked against its txid and run through the BCH virtual machine.
import { AbstractSimplePool } from 'nostr-tools/abstract-pool';
import { verifyEvent } from 'nostr-tools/pure';
import type { Filter } from 'nostr-tools/filter';
import { binToHex, decodeTransaction, hashTransaction, hexToBin } from '@bitauth/libauth';
import { getProvider } from './providers';
import { TAMBAT_RELAYS } from './config';
import {
  checkClaims,
  claimSpellings,
  claimsOf,
  eventValid,
  isEventShape,
  isNewer,
  linkVerdict,
  LINK_KIND,
  mainnetP2pkh,
  MAX_PROOF_INPUTS,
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
  /** A link resting on an on-chain proof that couldn't be read just now: neither passed nor failed. */
  | { state: 'unchecked' }
  | { state: 'not_linked' }
  /** No relay answered, so nothing was checked either way. */
  | { state: 'unreachable' };

/** Asks relays for events matching `filter`. Must not reject: resolves with what arrived and how many relays answered. */
export type RelayQuery = (filter: Filter) => Promise<{ events: unknown[]; reached: number }>;
/** Raw hex of a mainnet transaction, or null when it can't be read. Must not reject. */
export type TxReader = (txid: string) => Promise<string | null>;

// Bounds on what relays can make a visitor's browser do. Anyone can publish events that name an address, so a look-up
// checks each event's signature once, follows a few authors, and reads a few proof transactions; past that, a link is
// shown as unchecked, never as passed.
/** Events read from one relay round. */
export const MAX_EVENTS = 300;
/** Authors followed per look-up: a key is in a handful of genuine links, the rest is relay spam. */
export const MAX_AUTHORS = 20;
/** Proof transactions read per look-up. */
export const MAX_PROOF_TXS = 6;

/** One relay pool for a whole look-up (its rounds reuse the connections); `close` when done. */
export function relayPool(relays: string[] = TAMBAT_RELAYS, timeoutMs = 4000): { query: RelayQuery; close: () => void } {
  const reached = new Set<string>();
  const pool = new AbstractSimplePool({
    verifyEvent,
    websocketImplementation: globalThis.WebSocket,
    // A relay that accepts the connection but never answers must not hold the look-up past its timeout.
    maxWaitForConnection: timeoutMs,
    onRelayConnectionSuccess: (url) => reached.add(url),
  });
  return {
    query: async (filter) => {
      try {
        const events = await pool.querySync(relays, filter, { maxWait: timeoutMs });
        return { events, reached: reached.size };
      } catch {
        return { events: [], reached: reached.size };
      }
    },
    close: () => pool.destroy(),
  };
}

/** Mainnet transactions through the app's provider. */
export const chainTxReader: TxReader = async (txid) => {
  try {
    const hex = await getProvider('mainnet').getRawTransaction(txid);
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
 * transaction, is left out, so its link shows as unchecked rather than failed.
 */
export async function readEvidence(txids: string[], readTx: TxReader): Promise<Record<string, TxEvidence>> {
  const out: Record<string, TxEvidence> = {};
  await Promise.all(
    txids.map(async (txid) => {
      const raw = await readExact(readTx, txid);
      if (!raw) return;
      const tx = decodeTransaction(hexToBin(raw));
      if (typeof tx === 'string' || tx.inputs.length > MAX_PROOF_INPUTS) return;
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
 * Never rejects: a failed relay round reads as no events, and no relay answering at all gives `unreachable`.
 */
export async function lookupIdentities(addresses: string[], deps: { query: RelayQuery; readTx: TxReader }): Promise<Map<string, Identity>> {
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

  const found = await deps.query({ kinds: [LINK_KIND], '#i': [...spellings], limit: MAX_EVENTS });
  if (found.reached === 0) {
    for (const a of targets.keys()) out.set(a, { state: 'unreachable' });
    return out;
  }
  const payloads = [...targets.values()];
  const claimsATarget = (e: Event) => claimsOf(e).some((c) => c.payload && payloads.some((p) => sameBytes(p, c.payload!)));
  // Anyone can publish events naming an address. Cheapest check first: the BCH signature for the address (spam fails
  // it), then the event's own signature. Authors whose signed message checks out are followed before those whose link
  // rests on a transaction not read yet.
  const candidates = new Map<string, { e: Event; tx: boolean }>();
  for (const e of found.events.slice(0, MAX_EVENTS)) {
    if (!isEventShape(e) || e.kind !== LINK_KIND || candidates.has(e.id)) continue;
    const forms = payloads.map((p) => targetClaim(e, p)).filter((f) => f !== null);
    if (forms.length && eventValid(e)) candidates.set(e.id, { e, tx: !forms.includes('message') });
  }
  const ordered = [...candidates.values()].sort((a, b) => Number(a.tx) - Number(b.tx));
  const claimants = [...new Set(ordered.map((c) => c.e.pubkey))].slice(0, MAX_AUTHORS);
  // Each claimant's newest event decides (a newer one without the claim revokes it), so ask for it by author too. Only
  // an event that would be the newest so far has its signature checked.
  const latest = claimants.length ? await deps.query({ kinds: [LINK_KIND], authors: claimants, limit: MAX_EVENTS }) : { events: [] };
  const newest = new Map<string, Event>();
  for (const e of [...ordered.map((c) => c.e), ...latest.events.slice(0, MAX_EVENTS)]) {
    if (!isEventShape(e) || e.kind !== LINK_KIND || !claimants.includes(e.pubkey)) continue;
    const best = newest.get(e.pubkey);
    if ((best && !isNewer(e, best)) || !eventValid(e)) continue;
    newest.set(e.pubkey, e);
  }

  // Profiles of the claimants are asked for while the chain is read; only those of keys that pass are used.
  const profiles = newest.size ? deps.query({ kinds: [0], authors: [...newest.keys()], limit: MAX_EVENTS }) : null;
  // Read the chain only for proofs in newest events that still claim one of the addresses.
  const txids = new Set<string>();
  for (const e of newest.values()) if (claimsATarget(e)) for (const t of proofTxids(e)) txids.add(t);
  const txs = txids.size ? await readEvidence([...txids].slice(0, MAX_PROOF_TXS), deps.readTx) : {};

  const checked = new Map<string, ClaimsCheck>();
  for (const [a, payload] of targets) {
    let best: { npub: string; pubkey: string; createdAt: number; proof: 'message' | 'tx' } | null = null;
    let unchecked = false;
    for (const [pk, e] of newest) {
      if (!claimsOf(e).some((c) => c.payload && sameBytes(c.payload, payload))) continue;
      if (!checked.has(pk)) checked.set(pk, checkClaims(e, txs));
      const r = linkVerdict(payload, e, checked.get(pk)!);
      if (r.ok) {
        if (!best || r.createdAt > best.createdAt) best = r;
      } else if (r.why === 'tx_unread') unchecked = true;
    }
    out.set(a, best ? { state: 'linked', npub: best.npub, pubkey: best.pubkey, proof: best.proof } : { state: unchecked ? 'unchecked' : 'not_linked' });
  }

  if (profiles && [...out.values()].some((i) => i.state === 'linked')) {
    const { events } = await profiles;
    for (const [a, i] of out) {
      if (i.state !== 'linked') continue;
      const name = profileName(events.slice(0, MAX_EVENTS), i.pubkey);
      if (name) out.set(a, { ...i, name });
    }
  }
  return out;
}
