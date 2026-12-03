// Public config. The deployment default network is chipnet unless NEXT_PUBLIC_BCH_NETWORK=mainnet;
// users can switch at runtime (see lib/network.ts + useNetwork), so use the hook for the active one.
import { defaultNetwork } from './network';

export const DEFAULT_NETWORK = defaultNetwork();

// Banner links (BCH BLAZE requirement). Empty or unset = the banner hides that item.
export const SLIDES_URL = process.env.NEXT_PUBLIC_SLIDES_URL || '';
export const REPO_URL = process.env.NEXT_PUBLIC_REPO_URL || '';
export const EMBER_ADDRESS = process.env.NEXT_PUBLIC_EMBER_ADDRESS || '';

// The demo verifier's public key is served by GET /api/verifier (its private key is server-only).

// Identity badges (src/lib/tambatLookup.ts). NEXT_PUBLIC_TAMBAT_RELAYS: comma-separated wss:// relays asked for Tambat
// links (unset or no valid URL = the defaults below). NEXT_PUBLIC_TAMBAT_URL: the Tambat site a badge links to for the
// full step-by-step check (https:// only; the badge itself is checked in the visitor's browser, not there).
export const DEFAULT_TAMBAT_RELAYS = ['wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net', 'wss://relay.snort.social', 'wss://nostr.mom'];

/** wss:// URLs from a comma-separated list, deduplicated; anything else is dropped. Empty result = the defaults. */
export function parseRelays(list: string | undefined): string[] {
  const urls = (list ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => {
      try {
        return new URL(s).protocol === 'wss:';
      } catch {
        return false;
      }
    });
  return urls.length ? [...new Set(urls)] : DEFAULT_TAMBAT_RELAYS;
}

export const TAMBAT_RELAYS = parseRelays(process.env.NEXT_PUBLIC_TAMBAT_RELAYS);
/** How the text names the relays a visitor's browser connects to: the defaults, or the ones this deployment set. */
export function relaysText(relays: readonly string[]): string {
  return relays.join() === DEFAULT_TAMBAT_RELAYS.join() ? 'the default public Nostr relays' : 'the Nostr relays this site is set to use';
}
export const TAMBAT_RELAYS_TEXT = relaysText(TAMBAT_RELAYS);

export const DEFAULT_TAMBAT_URL = 'https://tambat.sasateguh.com';

/**
 * The origin and path of a URL written with `https://`, rebuilt from the parsed URL (never the raw value), with no trailing
 * slash. Anything else is the default: another scheme (http, javascript), a query, fragment or credentials (the look-up
 * link adds its own query), or a value that doesn't start with `https://`, such as `https:tambat.example`, which the parser
 * accepts but is most likely a typo.
 */
export function parseTambatUrl(raw: string | undefined): string {
  const s = (raw ?? '').trim();
  try {
    const u = new URL(s);
    if (/^https:\/\//i.test(s) && !u.search && !u.hash && !u.username && !u.password) return `${u.origin}${u.pathname}`.replace(/\/+$/, '');
  } catch {
    /* not a URL */
  }
  return DEFAULT_TAMBAT_URL;
}

export const TAMBAT_URL = parseTambatUrl(process.env.NEXT_PUBLIC_TAMBAT_URL);
/** The host badges link to, for text that names it (TAMBAT_URL is always a valid https:// URL). */
export const TAMBAT_HOST = new URL(TAMBAT_URL).host;
/** Tambat's look-up page for an npub or address: every check, step by step. */
export const tambatLookupUrl = (q: string) => `${TAMBAT_URL}/lookup?q=${encodeURIComponent(q)}`;
