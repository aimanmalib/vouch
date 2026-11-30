// Suggested forfeit destinations for mainnet pledges. Only addresses taken from a project's
// official site, re-checked when this file is edited. Chipnet has no official counterparts, so
// the list is empty there. Do not add an address from memory, a chat, or a third-party post.
import type { BchNetwork } from './network';

export interface SuggestedBeneficiary {
  name: string;
  address: string;
  /** What they are, in a short clause. */
  blurb: string;
  /** Official page where the address was published. */
  sourceUrl: string;
  /** Calendar date (Africa/Lagos) the source page was read. */
  checkedOn: string;
  sourceLabel: string;
}

/** Bitcoin Cash Node 3-of-5 funding multisig, from https://bitcoincashnode.org/en/ (Donate). */
export const BCHN_MAINNET: SuggestedBeneficiary = {
  name: 'Bitcoin Cash Node (BCHN)',
  address: 'bitcoincash:pq22wvjxu3et9rxgw8zgwcs0j3270gs6lumlq52mxl',
  blurb: '3-of-5 multisig for node operations, including personnel, equipment and contracting.',
  sourceUrl: 'https://bitcoincashnode.org/en/',
  sourceLabel: 'bitcoincashnode.org',
  checkedOn: '2026-11-30',
};

export const MAINNET_SUGGESTIONS: readonly SuggestedBeneficiary[] = [BCHN_MAINNET];

export function suggestionsFor(network: BchNetwork): readonly SuggestedBeneficiary[] {
  return network === 'mainnet' ? MAINNET_SUGGESTIONS : [];
}
