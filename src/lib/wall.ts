// Public wall: shared types and pure helpers (client + server).
// A listing holds only what's needed to rebuild the contract and draw the card. Every state and
// figure is derived from the chain on the server (src/server/wallState.ts), never from the client.
import type { BchNetwork } from './providers';

export type Visibility = 'public' | 'unlisted';
export type WallState = 'active' | 'kept' | 'paid';
/** How a paid pledge ended. */
export type PaidHow = 'broken' | 'forfeited';

export const HABIT_MAX = 140;
/** Display name for a verifier or author, supplied by the staker (not a verified identity). */
export const NAME_MAX = 80;
/** Optional off-chain proof the verifier can check (a short note or an https link). */
export const PROOF_MAX = 500;
/** Each staker key can hold this many active listings at once. */
export const MAX_ACTIVE_PER_STAKER = 5;
/**
 * The wall checks identity badges for at most this many listed pledges (the newest with badges on). One look-up covers
 * them all and its bounds on relay spam are shared between their addresses, so the more it covers, the less spam it
 * takes to leave every badge unchecked. The others show theirs on their own page.
 */
export const WALL_BADGES_MAX = 20;

export const VISIBILITY_COPY = {
  public: { label: 'Listed on the wall', help: 'Shows on the wall: the goal, the stake, the deadline, and how it ends. Your address is shortened.' },
  unlisted: { label: 'Unlisted', help: 'Hidden from the wall. The coins, amount and payout are still visible on-chain to anyone with the address.' },
} as const;

/** Chipnet pledges default to the wall (so it can fill); mainnet ones start unlisted. */
export const defaultVisibility = (network: BchNetwork): Visibility => (network === 'mainnet' ? 'unlisted' : 'public');

/**
 * Habit text as stored and shown: control and bidi-override characters removed, whitespace
 * collapsed, 1..140 characters. Returns null if nothing is left or it's too long. (React escapes
 * it on render; this only keeps the stored text tidy.)
 */
export function cleanHabit(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const s = input
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s || [...s].length > HABIT_MAX) return null;
  return s;
}

function tidyText(input: unknown, max: number): string | null {
  if (typeof input !== 'string') return null;
  const s = input
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s || [...s].length > max) return null;
  return s;
}

/** Verifier/author display name as stored: same tidy rules as the habit, 1..NAME_MAX characters. */
export function cleanDisplayName(input: unknown): string | null {
  return tidyText(input, NAME_MAX);
}

/**
 * Optional proof note or https URL. javascript:, data:, and non-https URLs are refused.
 * Returns null if empty or invalid; callers that want to clear the field should send ''.
 */
export function cleanProof(input: unknown): string | null {
  const s = tidyText(input, PROOF_MAX);
  if (!s) return null;
  const lower = s.toLowerCase();
  if (/^(javascript|data|file|blob|vbscript):/i.test(s) || lower.includes('javascript:')) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !lower.startsWith('https:')) return null;
  return s;
}

export interface WallCard {
  pledgeId: string;
  network: BchNetwork;
  version: 1 | 2;
  habit: string;
  /** e.g. "bchtest:qz0d…h80q" — never the full address (only `identity` and WallIdentities carry it, when the staker turns badges on). */
  stakerShort: string;
  stakeSats: string;
  state: WallState;
  paidHow?: PaidHow;
  /** v2: M and N. v1: the single verifier. */
  threshold?: number;
  verifierCount: number;
  /** Signatures that ended it (from the spending tx); null while active (signatures live in links, not on chain). */
  sealsCollected: number | null;
  /** v1: who verifies. */
  verifierType?: 'demo' | 'friend';
  /** Name the staker gave for the verifier. Display only; not a verified identity. */
  verifierName?: string;
  /** Optional off-chain proof note or https link. */
  proof?: string;
  /** ms, funding tx time when known. */
  lockedAt?: number;
  /** ms, when the listing was accepted. */
  listedAt?: number;
  deadline: number; // block height
  /** ms, estimated from the tip height while active. */
  deadlineAt?: number;
  /** ms, block time of the tx that ended it. */
  endedAt?: number;
  contractAddress: string;
  endTxid?: string;
  /** README chipnet test runs seeded onto the wall. */
  legacy: boolean;
  /**
   * Only on the one-pledge read (`GET /api/wall?id=`, not cached at the edge) and only when the staker turned on identity
   * badges: the staker's full P2PKH address, so a visitor's browser can check which Nostr key it is linked to
   * (src/lib/tambatLookup.ts). Verifier addresses are never included.
   */
  identity?: { staker: string };
  /**
   * Only on wall cards (`GET /api/wall?network=`, cached at the edge): the staker turned identity badges on. The wall never
   * carries the address itself; the wall page reads it from `GET /api/wall?network=&identities=1`, which isn't cached.
   */
  showIdentity?: true;
}

/**
 * `GET /api/wall?network=&identities=1` (not cached at the edge, so turning badges off takes effect at once): pledge id →
 * the staker's full P2PKH address, for the newest WALL_BADGES_MAX visible listings whose staker turned identity badges on.
 */
export interface WallIdentities {
  network: BchNetwork;
  identities: Record<string, string>;
}

export interface WallStats {
  vouchesMade: number;
  bchLockedSats: string;
  keptCount: number;
  paidCount: number;
}

export interface WallResponse {
  network: BchNetwork;
  cards: WallCard[];
  stats: WallStats;
  /** ms */
  generatedAt: number;
  /** False when the registry isn't configured and only the bundled legacy list is shown. */
  registry: 'turso' | 'legacy-only';
  /** Lock and end events from listed pledges that have a start time. Omitted when empty. */
  series?: Array<{ t: number; tvlSats: string; activeCount: number; vouchesMade: number }>;
}

export function statsOf(cards: WallCard[]): WallStats {
  let locked = 0n;
  for (const c of cards) if (c.state === 'active') locked += BigInt(c.stakeSats);
  return {
    vouchesMade: cards.length,
    bchLockedSats: locked.toString(),
    keptCount: cards.filter((c) => c.state === 'kept').length,
    paidCount: cards.filter((c) => c.state === 'paid').length,
  };
}

export function shortAddress(address: string): string {
  const [prefix, body = ''] = address.includes(':') ? address.split(':') : ['', address];
  if (body.length <= 10) return address;
  return `${prefix ? prefix + ':' : ''}${body.slice(0, 4)}…${body.slice(-4)}`;
}
