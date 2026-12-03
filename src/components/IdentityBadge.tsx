'use client';
// Identity badges: is the staker's key on this pledge linked to a Nostr key with Tambat (NIP-39)? Checked in this
// browser (src/lib/tambatLookup.ts); the link opens Tambat's step-by-step check of the same link (a third-party site).
import { useEffect, useState } from 'react';
import type { Identity } from '@/lib/tambatLookup';
import { shortNpub } from '@/lib/format';
import { TAMBAT_HOST, tambatLookupUrl } from '@/lib/config';
import { mainnetSpelling } from '@/lib/network';

const CACHE_MS = 60_000;
const cache = new Map<string, { at: number; value: Promise<Map<string, Identity>> }>();

/**
 * One look-up per set of addresses, shared by every badge that asks within a minute. The checking code is loaded only
 * here, so pages without badges don't download it.
 */
function lookupCached(addresses: string[]): Promise<Map<string, Identity>> {
  const key = addresses.join(',');
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = import('@/lib/tambatLookup')
    .then(async ({ chainTxReader, lookupIdentities, relayPool }) => {
      const relays = relayPool();
      try {
        return await lookupIdentities(addresses, { query: relays.query, readTx: chainTxReader });
      } finally {
        relays.close();
      }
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
        page connects to the default public Nostr relays, which see your IP and the addresses being looked up. A link
        proven on chain is read from a public BCH server, which also sees your IP. A pledge’s own page shows the full
        badge, which links to {TAMBAT_HOST}, a third-party site.
      </p>
    );
  }
  return (
    <p className="footnote id-note" data-testid="id-note">
      Tambat links (NIP-39) are checked in your browser: a link means the staker’s key signed for that Nostr key. Profile
      names are chosen by their owners. This page connects to the default public Nostr relays, which see your IP and the
      address being looked up. A link proven on chain is read from a public BCH server, which also sees your IP. Badge
      links go to {TAMBAT_HOST}, a third-party site.
    </p>
  );
}
