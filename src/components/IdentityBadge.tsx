'use client';
// Identity badges: is a key on this pledge linked to a Nostr key with Tambat (NIP-39)? Checked in this browser
// (src/lib/tambatLookup.ts); the link opens Tambat's step-by-step check of the same link.
import { useEffect, useState } from 'react';
import type { Identity } from '@/lib/tambatLookup';
import { shortNpub } from '@/lib/format';
import { tambatLookupUrl } from '@/lib/config';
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

function Check() {
  return (
    <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" focusable="false">
      <path d="M2.5 6.4 5 8.8l4.6-5.6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** One line under a staker or verifier: the Nostr key this address is linked to, or why there's none to show. */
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
        <span className="badge id-badge" title={`Checked in your browser: the key of ${address} signed for this Nostr key${identity.proof === 'tx' ? ' (on-chain proof)' : ''}.`}>
          <Check />
          <span className="id-sr">Linked to </span>
          Nostr
        </span>
        <a className="id-who" href={tambatLookupUrl(identity.npub)} target="_blank" rel="noreferrer" title={identity.npub}>
          {identity.name ? (
            <>
              {identity.name} <span className="id-npub">{shortNpub(identity.npub)}</span>
            </>
          ) : (
            <span className="id-npub">{shortNpub(identity.npub)}</span>
          )}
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

/** Said once under the badges: what was checked, and that profile names are self-chosen. */
export function IdentityNote() {
  return (
    <p className="footnote id-note" data-testid="id-note">
      Nostr links are Tambat links (NIP-39), checked in your browser: each key signed for its Nostr key. Profile names are chosen by their owners.
    </p>
  );
}
