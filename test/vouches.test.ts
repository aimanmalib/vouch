import { describe, it, expect } from 'vitest';
import { normalizeVouch, parseVouches, vouchesForKey, type SavedVouch } from '@/lib/vouches';

const base: SavedVouch = {
  id: 'ab'.repeat(16),
  promise: 'Show up',
  stakeSats: '20000',
  deadline: 1000,
  contractAddress: 'bchtest:qptest',
  network: 'chipnet',
  stakerPubkey: '02' + 'ab'.repeat(32),
  verifierPubkey: '03' + 'cd'.repeat(32),
  savedAt: 1,
};

describe('my vouches storage', () => {
  it('keeps a well-formed record and drops junk', () => {
    expect(normalizeVouch(base)?.id).toBe(base.id);
    expect(normalizeVouch({ ...base, id: 'nope' })).toBeNull();
    expect(parseVouches(JSON.stringify([base, { id: 'x' }]))).toHaveLength(1);
  });

  it('filters by the verifier key, including a quorum slot', () => {
    const key = '02' + '11'.repeat(32);
    const a = { ...base, id: '11'.repeat(16), verifierPubkey: key };
    const b = { ...base, id: '22'.repeat(16), verifierPubkey: '03' + '22'.repeat(32), verifierPubkeys: [key, '03' + '22'.repeat(32)], version: 2 as const };
    const c = { ...base, id: '33'.repeat(16), verifierPubkey: '03' + '33'.repeat(32) };
    expect(vouchesForKey([a, b, c], key).map((v) => v.id)).toEqual([a.id, b.id]);
  });
});
