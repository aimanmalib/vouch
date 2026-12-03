// GET /api/wall?network=&identities=1 carries full staker addresses: it must never be kept at the edge.
import { describe, it, expect, vi } from 'vitest';

// connection() needs a request scope; the handler only awaits it to opt out of static rendering.
vi.mock('next/server', async (importOriginal) => ({ ...(await importOriginal<typeof import('next/server')>()), connection: async () => {} }));

const { GET } = await import('@/app/api/wall/route');
const { NextRequest } = await import('next/server');

const get = (query: string) => GET(new NextRequest(`http://localhost/api/wall?${query}`));

describe('GET /api/wall identities read', () => {
  // Without a registry the store holds only the seeds, none with badges on, so the body is empty here; what the read
  // carries (and leaves out) is tested on readWallIdentities in test/wall.test.ts.
  it('answers with no-store, for either network', async () => {
    for (const network of ['chipnet', 'mainnet'] as const) {
      const res = await get(`network=${network}&identities=1`);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({ network, identities: {} });
    }
  });

  it('refuses an unknown network, as the wall read does', async () => {
    const res = await get('network=testnet&identities=1');
    expect(res.status).toBe(400);
  });
});
