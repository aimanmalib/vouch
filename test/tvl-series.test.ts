import { describe, it, expect } from 'vitest';
import { seriesFromCards } from '@/lib/tvlSeries';

describe('seriesFromCards', () => {
  it('steps through locks and ends without inventing amounts', () => {
    const series = seriesFromCards(
      [
        { stakeSats: '10000', state: 'kept', lockedAt: 1_000, endedAt: 3_000 },
        { stakeSats: '25000', state: 'active', lockedAt: 2_000 },
      ],
      4_000,
    );
    expect(series).toEqual([
      { t: 1_000, tvlSats: '10000', activeCount: 1, vouchesMade: 1 },
      { t: 2_000, tvlSats: '35000', activeCount: 2, vouchesMade: 2 },
      { t: 3_000, tvlSats: '25000', activeCount: 1, vouchesMade: 2 },
      { t: 4_000, tvlSats: '25000', activeCount: 1, vouchesMade: 2 },
    ]);
  });

  it('falls back to listedAt, skips cards with no start, and ignores an end before the start', () => {
    const series = seriesFromCards(
      [
        { stakeSats: '1000', state: 'active' }, // no time: skipped
        { stakeSats: '2000', state: 'paid', listedAt: 5, endedAt: 1 }, // end before start: lock only
        { stakeSats: '3000', state: 'active', listedAt: 10 },
      ],
      10,
    );
    expect(series).toEqual([
      { t: 5, tvlSats: '2000', activeCount: 1, vouchesMade: 1 },
      { t: 10, tvlSats: '5000', activeCount: 2, vouchesMade: 2 },
    ]);
  });

  it('is empty when there is nothing to plot', () => {
    expect(seriesFromCards([], 1)).toEqual([]);
    expect(seriesFromCards([{ stakeSats: '1', state: 'active' }], 1)).toEqual([]);
  });
});
