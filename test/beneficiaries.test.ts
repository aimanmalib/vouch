import { describe, it, expect } from 'vitest';
import { decodeCashAddress } from '@bitauth/libauth';
import { BCHN_MAINNET, suggestionsFor } from '@/lib/beneficiaries';

describe('suggested beneficiaries', () => {
  it('mainnet includes the official BCHN funding address; chipnet is empty', () => {
    expect(suggestionsFor('chipnet')).toEqual([]);
    const list = suggestionsFor('mainnet');
    expect(list).toHaveLength(1);
    expect(list[0]).toBe(BCHN_MAINNET);
    expect(BCHN_MAINNET.address).toBe('bitcoincash:pq22wvjxu3et9rxgw8zgwcs0j3270gs6lumlq52mxl');
    expect(BCHN_MAINNET.sourceUrl).toBe('https://bitcoincashnode.org/en/');
    const decoded = decodeCashAddress(BCHN_MAINNET.address);
    expect(typeof decoded).not.toBe('string');
    expect((decoded as { prefix: string }).prefix).toBe('bitcoincash');
  });
});
