'use client';
// Identity badges: is the staker's key on this pledge linked to a Nostr key with Tambat (NIP-39)? Checked in this
// browser (src/lib/tambatLookup.ts); the link opens Tambat's step-by-step check of the same link (a third-party site).
import { useEffect, useState } from 'react';
import type { Identity, RelayQuery } from '@/lib/tambatLookup';
import { sharedRunner } from '@/lib/sharedPool';
import { shortNpub } from '@/lib/format';
import { TAMBAT_HOST, TAMBAT_RELAYS_TEXT, tambatLookupUrl } from '@/lib/config';
import { mainnetSpelling } from '@/lib/network';

const CACHE_MS = 60_000;
const cache = new Map<string, { at: number; value: Promise<Map<string, Identity>> }>();
/** Look-ups running at once. They share one relay pool, so a wall of cards opens one connection to each relay. */
const MAX_LOOKUPS = 4;
let runLookup: (<T>(task: (relays: { query: RelayQuery }) => Promise<T>) => Promise<T>) | null = null;

/**
 * One look-up per set of addresses, shared by every badge that asks within a minute. The checking code is loaded only
 * here, so pages without badges don't download it.
 */
function lookupCached(addresses: string[]): Promise<Map<string, Identity>> {
  const key = addresses.join(',');
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = import('@/lib/tambatLookup')
    .then(({ chainTxReader, lookupIdentities, relayPool }) => {
      runLookup ??= sharedRunner(() => relayPool(), MAX_LOOKUPS);
      return runLookup((relays) => lookupIdentities(addresses, { query: relays.query, readTx: chainTxReader }));
    })
    .catch(() => new Map<string, Identity>(addresses.map((a) => [a, { state: 'unreachable' }])));
  cache.set(key, { at: Date.now(), value });
  return value;
}

/** The identity of each address, or null while they're being checked. */
export function useIdentities(addresses: readonly string[]): Map<string, Identity> | null {
  const key = [...new Set(addresses)].sort().join(',');
  const [result, setResult] = useState<{ key: string; map: Map<string, Identity> } | null>(null);
  useEffect(() => {
    if (!key) return;
    let live = true;
    void lookupCached(key.split(',')).then((map) => {
      if (live) setResult({ key, map });
    });
    return () => {
      live = false;
    };
  }, [key]);
  return result?.key === key ? result.map : null;
}

const NONE: ReadonlyMap<string, Identity> = new Map();

/**
 * The identity of each address, each looked up on its own, as its pledge page does: one address's relay spam or proof
 * transactions can't use up another's bounds. They start in the order given, MAX_LOOKUPS at a time; an address is missing
 * from the map until its own look-up is done.
 */
export function useIdentitiesEach(addresses: readonly string[]): ReadonlyMap<string, Identity> {
  const key = [...new Set(addresses)].join(',');
  const [found, setFound] = useState<{ key: string; map: ReadonlyMap<string, Identity> }>({ key: '', map: NONE });
  useEffect(() => {
    if (!key) return;
    let live = true;
    for (const a of key.split(',')) {
      void lookupCached([a]).then((map) => {
        if (!live) return;
        const identity = map.get(a) ?? { state: 'unreachable' as const };
        setFound((prev) => ({ key, map: new Map(prev.key === key ? prev.map : NONE).set(a, identity) }));
      });
    }
    return () => {
      live = false;
    };
  }, [key]);
  return found.key === key ? found.map : NONE;
}

/**
 * A wall card's line under the staker (null or undefined `identity`: still checking). The card is itself a link to the
 * pledge's page, which has the full badge, so this line holds no link, no profile name and no full address, and it isn't
 * announced as it changes (a wall can hold many).
 */
export function CardBadge({ identity }: { identity: Identity | null | undefined }) {
  if (identity?.state === 'linked') {
    return (
      <div className="id-line id-compact" data-testid="id-linked">
        <span className="badge id-badge" title={`Checked in your browser: the staker’s key signed for this Nostr key${identity.proof === 'tx' ? ' (on-chain proof)' : ''}.`}>
          Tambat link
        </span>
        <span className="id-npub" title={identity.npub}>
          {shortNpub(identity.npub)}
        </span>
      </div>
    );
  }
  const [testid, text] = !identity
    ? ['id-checking', 'Checking Nostr link…']
    : identity.state === 'unchecked'
      ? ['id-unchecked', 'Nostr link not fully checked']
      : identity.state === 'unreachable'
        ? ['id-unreachable', 'Couldn’t reach Nostr relays']
        : ['id-not-linked', 'No Nostr link'];
  return (
    <div className="id-line id-compact" data-testid={testid}>
      <span className="id-muted">{text}</span>
    </div>
  );
}

/** One line under the staker: the Nostr key this address is linked to, or why there's none to show. */
export function IdentityBadge({ address, identity, label }: { address: string; identity: Identity | null | undefined; label?: string }) {
  const lead = label ? <span className="id-label">{label}</span> : null;
  if (!identity) {
    return (
      <div className="id-line" aria-live="polite" data-testid="id-checking">
        {lead}
        <span className="id-muted">Checking Nostr link…</span>
      </div>
    );
  }
  if (identity.state === 'linked') {
    return (
      <div className="id-line" aria-live="polite" data-testid="id-linked">
        {lead}
        <span
          className="badge id-badge"
          title={`Checked in your browser: the key of ${address} signed for this Nostr key${identity.proof === 'tx' ? ' (on-chain proof)' : ''}.`}
        >
          Tambat link
        </span>
        <a className="id-who" href={tambatLookupUrl(identity.npub)} target="_blank" rel="noreferrer" title={identity.npub}>
          <span className="id-npub">{shortNpub(identity.npub)}</span>
          {identity.name ? <span className="id-name"> {identity.name} (self-chosen)</span> : null}
        </a>
      </div>
    );
  }
  if (identity.state === 'unchecked') {
    return (
      <div className="id-line" aria-live="polite" data-testid="id-unchecked">
        {lead}
        <span className="id-muted">
          Couldn’t fully check this key’s Nostr link just now.{' '}
          <a href={tambatLookupUrl(mainnetSpelling(address))} target="_blank" rel="noreferrer">
            Check it on Tambat
          </a>
        </span>
      </div>
    );
  }
  return (
    <div className="id-line" aria-live="polite" data-testid={identity.state === 'unreachable' ? 'id-unreachable' : 'id-not-linked'}>
      {lead}
      <span className="id-muted">{identity.state === 'unreachable' ? 'Couldn’t reach Nostr relays to check.' : 'No Nostr link for this key.'}</span>
    </div>
  );
}

/**
 * Said once under the badges: what was checked, that names are self-chosen, and that this page talks to third-party
 * relays, a BCH server and Tambat. `wall`: the wording for the wall, whose cards link to each pledge's own page.
 */
export function IdentityNote({ wall = false }: { wall?: boolean }) {
  if (wall) {
    return (
      <p className="footnote id-note" data-testid="id-note">
        Tambat links (NIP-39) are checked in your browser: a link means the staker’s key signed for that Nostr key. This
        page connects to {TAMBAT_RELAYS_TEXT}, which see your IP and the addresses being looked up. A link proven on chain
        is read from a public BCH server, which also sees your IP. A pledge’s own page shows the full badge, which links to{' '}
        {TAMBAT_HOST}, a third-party site.
      </p>
    );
  }
  return (
    <p className="footnote id-note" data-testid="id-note">
      Tambat links (NIP-39) are checked in your browser: a link means the staker’s key signed for that Nostr key. Profile
      names are chosen by their owners. This page connects to {TAMBAT_RELAYS_TEXT}, which see your IP and the address
      being looked up. A link proven on chain is read from a public BCH server, which also sees your IP. Badge links go
      to {TAMBAT_HOST}, a third-party site.
    </p>
  );
}
