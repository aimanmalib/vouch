// GET  /api/wall?network=chipnet|mainnet  -> cards + stats, derived from the chain (edge-cached)
// GET  /api/wall?id=<pledgeId>            -> one listed pledge (404 if missing or hidden)
// GET  /api/wall?network=&verifier=<pubkey> -> listed pledges where this key is a verifier
// GET  /api/wall?network=&identities=1     -> staker addresses for the wall's identity badges (not cached)
// POST /api/wall {pledge, listSecret, listNonce, habit, verifierName?, proof?} -> list a pledge
// PATCH /api/wall {pledgeId, listSecret, listNonce, verifierName?, proof?, showIdentity?} -> edit display fields
import { NextResponse, connection, type NextRequest } from 'next/server';
import { jsonError, networkParam } from '@/server/http';
import { clientIp } from '@/server/rateLimit';
import { listPledge, readWall, readWallIdentities, readPledge, readForVerifier, updateListing, restChain, readyWallStore } from '@/server/wall';
import { VerifierError } from '@/server/verifier';

/** Shared cache at the edge: judges' traffic hits Vercel's cache, not the chain upstreams. */
const CACHE = 'public, max-age=0, s-maxage=45, stale-while-revalidate=300';

export async function GET(req: NextRequest) {
  await connection();
  try {
    const store = await readyWallStore();
    const q = req.nextUrl.searchParams;
    const id = q.get('id');
    if (id) {
      const card = await readPledge(id, { store, chain: restChain });
      if (!card) return NextResponse.json({ error: 'Pledge not found' }, { status: 404, headers: { 'cache-control': 'no-store' } });
      // A card with identity carries the staker's full address: not kept at the edge, so turning badges off takes effect at once.
      return NextResponse.json({ card }, { headers: { 'cache-control': card.identity ? 'no-store' : CACHE } });
    }
    const verifier = q.get('verifier');
    if (verifier) {
      const network = networkParam(q.get('network') ?? 'chipnet');
      const cards = await readForVerifier(network, verifier, { store, chain: restChain });
      return NextResponse.json({ network, cards }, { headers: { 'cache-control': 'no-store' } });
    }
    const network = networkParam(q.get('network') ?? 'chipnet');
    if (q.get('identities') === '1') {
      // Full staker addresses: not kept at the edge, so turning badges off takes effect at once.
      return NextResponse.json(await readWallIdentities(network, { store }), { headers: { 'cache-control': 'no-store' } });
    }
    const wall = await readWall(network, { store, chain: restChain });
    return NextResponse.json(wall, { headers: { 'cache-control': CACHE } });
  } catch (e) {
    return jsonError(e);
  }
}

export async function POST(req: NextRequest) {
  try {
    const store = await readyWallStore();
    const body = (await req.json().catch(() => null)) as {
      pledge?: unknown;
      listSecret?: unknown;
      listNonce?: unknown;
      habit?: unknown;
      verifierName?: unknown;
      proof?: unknown;
    } | null;
    if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Bad request' }, { status: 400 });
    const res = await listPledge(
      {
        pledge: body.pledge,
        listSecret: body.listSecret,
        listNonce: body.listNonce,
        habit: body.habit,
        verifierName: body.verifierName,
        proof: body.proof,
        ip: clientIp(req.headers),
      },
      { store, chain: restChain },
    );
    return NextResponse.json(res, { headers: { 'cache-control': 'no-store' } });
  } catch (e) {
    return jsonError(e);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const store = await readyWallStore();
    const body = (await req.json().catch(() => null)) as {
      pledgeId?: unknown;
      listSecret?: unknown;
      listNonce?: unknown;
      verifierName?: unknown;
      proof?: unknown;
      showIdentity?: unknown;
    } | null;
    if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Bad request' }, { status: 400 });
    if (body.pledgeId == null) throw new VerifierError('Missing pledge id');
    const res = await updateListing(
      {
        pledgeId: body.pledgeId,
        listSecret: body.listSecret,
        listNonce: body.listNonce,
        verifierName: body.verifierName,
        proof: body.proof,
        showIdentity: body.showIdentity,
        ip: clientIp(req.headers),
      },
      { store, chain: restChain },
    );
    return NextResponse.json(res, { headers: { 'cache-control': 'no-store' } });
  } catch (e) {
    return jsonError(e);
  }
}
