// Identity look-up (src/lib/tambatLookup.ts) against fake relays and a fake chain: which rounds it asks, and what it
// shows when relays are down, a link was revoked, a relay serves a forgery, or an on-chain proof can't be read.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { npubEncode } from 'nostr-tools/nip19';
import type { Filter } from 'nostr-tools/filter';
import { binToBase64, CashAddressType, encodeCashAddress, flattenBinArray, hash160, secp256k1 } from '@bitauth/libauth';
import {
  lookupIdentities,
  readEvidence,
  relayPool,
  MAX_AUTHORS_PER_ADDRESS,
  MAX_CHECKS,
  MAX_TXS_PER_EVENT,
  PAGE_BUDGET,
  WALL_BUDGET,
  type RelayQuery,
  type TxReader,
} from '@/lib/tambatLookup';
import { WALL_BADGES_MAX } from '@/lib/wall';
import { MAX_EVENTS_PER_AUTHOR } from '@/lib/tambat';
import { parseRelays, parseTambatUrl, relaysText, DEFAULT_TAMBAT_RELAYS, DEFAULT_TAMBAT_URL, tambatLookupUrl } from '@/lib/config';
import { mainnetP2pkh, messageHash, verificationText } from '@/lib/tambat';

const V = JSON.parse(readFileSync(new URL('./fixtures/tambat-links.json', import.meta.url), 'utf8'));
const P = V.paytacaMessage;
const T = V.otherClientTxAndMessage;

/** A relay set holding `events`, answering filters by kind, author and #i like a NIP-01 relay. */
function relays(events: unknown[], reached = 3) {
  const asked: Filter[] = [];
  const query: RelayQuery = async (f) => {
    asked.push(f);
    const hits = (events as Array<{ kind: number; pubkey: string; tags: string[][] }>).filter(
      (e) =>
        (!f.kinds || f.kinds.includes(e.kind)) &&
        (!f.authors || f.authors.includes(e.pubkey)) &&
        (!f['#i'] || e.tags.some((t) => t[0] === 'i' && f['#i']!.includes(t[1]))),
    );
    return { events: hits, reached };
  };
  return { query, asked };
}
const chain = (txs: Record<string, string>): TxReader => async (txid) => txs[txid] ?? null;
const noChain: TxReader = async () => null;
const chipnetOf = (a: string) => encodeCashAddress({ prefix: 'bchtest', type: CashAddressType.p2pkh, payload: mainnetP2pkh(a)!.payload }).address;
const profile = (sk: Uint8Array, name: string) => finalizeEvent({ kind: 0, created_at: 5, tags: [], content: JSON.stringify({ name }) }, sk);
const STRANGER = 'bitcoincash:qqyx49mu0kkn9ftfj6hje6g2wfer34yfnq5tahq3q6';

/** A wallet key linked to a Nostr key of our own, so we can also sign its later events and its profile. */
function ownLink(n: number) {
  const sk = new Uint8Array(32).fill(n);
  const bchPriv = new Uint8Array(32).fill(n + 100);
  const pub = secp256k1.derivePublicKeyCompressed(bchPriv) as Uint8Array;
  const address = encodeCashAddress({ prefix: 'bitcoincash', type: CashAddressType.p2pkh, payload: hash160(pub) }).address;
  const r = secp256k1.signMessageHashRecoverableCompact(bchPriv, messageHash(verificationText(npubEncode(getPublicKey(sk)))));
  if (typeof r === 'string') throw new Error(r);
  const sig = binToBase64(flattenBinArray([Uint8Array.of(31 + r.recoveryId), r.signature]));
  return { sk, address, event: finalizeEvent({ kind: 10011, created_at: 100, tags: [['i', `bch:${address}`, sig]], content: '' }, sk) };
}

describe('lookupIdentities', () => {
  it('finds a signed-message link for a chipnet address in three rounds and adds the profile name', async () => {
    const { query, asked } = relays([P.event]);
    const staker = chipnetOf(P.address);
    const ids = await lookupIdentities([staker, STRANGER], { query, readTx: noChain });
    expect(ids.get(staker)).toEqual({ state: 'linked', npub: 'npub16lxyujttr050u2a884r0xszc7wjjfzqkyy0u7qlh9ghmswcdkf3sascsuz', pubkey: P.event.pubkey, proof: 'message' });
    expect(ids.get(STRANGER)).toEqual({ state: 'not_linked' });
    expect(asked.map((f) => Object.keys(f).sort().join(','))).toEqual(['#i,kinds,limit', 'authors,kinds,limit', 'authors,kinds,limit']);
    expect(asked[0]['#i']).toEqual(expect.arrayContaining([`bch:${P.address}`, `bch:${P.address.split(':')[1]}`, `bitcoincash:${P.address.split(':')[1]}`]));
    expect(asked[1].authors).toEqual([P.event.pubkey]);
    expect(asked[2]).toMatchObject({ kinds: [0], authors: [P.event.pubkey] });
  });

  it('adds the linked key’s own profile name; a profile signed by another key is ignored', async () => {
    const a = ownLink(3);
    const ids = await lookupIdentities([a.address], { query: relays([a.event, profile(a.sk, 'Miguel (StrungSafe)')]).query, readTx: noChain });
    expect(ids.get(a.address)).toMatchObject({ state: 'linked', name: 'Miguel (StrungSafe)' });
    const other = await lookupIdentities([a.address], { query: relays([a.event, profile(new Uint8Array(32).fill(33), 'Impostor')]).query, readTx: noChain });
    expect(other.get(a.address)).toMatchObject({ state: 'linked' });
    expect(other.get(a.address)).not.toHaveProperty('name');
  });

  it('says unreachable, not "not linked", when no relay can be reached', async () => {
    const { query, asked } = relays([P.event], 0);
    const ids = await lookupIdentities([P.address, STRANGER], { query, readTx: noChain });
    expect([...ids.values()]).toEqual([{ state: 'unreachable' }, { state: 'unreachable' }]);
    expect(asked).toHaveLength(1);
  });

  it('a newer event without the claim (from the authors round) revokes the link the #i round found', async () => {
    const old = P.event;
    let round = 0;
    const query: RelayQuery = async (f) => {
      round++;
      if (round === 1) return { events: [old], reached: 2 };
      // The author's newest event no longer claims the address; we can't sign as that real key, so a forged
      // "newer" event must be ignored, and the real old one still stands.
      return { events: f.authors ? [{ ...old, created_at: old.created_at + 10, tags: [] }] : [], reached: 2 };
    };
    const ids = await lookupIdentities([P.address], { query, readTx: noChain });
    expect(ids.get(P.address)).toMatchObject({ state: 'linked' });
  });

  it('a revocation signed by the author wins over the link', async () => {
    const a = ownLink(4);
    const revoked = finalizeEvent({ kind: 10011, created_at: 200, tags: [], content: '' }, a.sk);
    expect((await lookupIdentities([a.address], { query: relays([a.event]).query, readTx: noChain })).get(a.address)).toMatchObject({ state: 'linked' });
    expect((await lookupIdentities([a.address], { query: relays([a.event, revoked]).query, readTx: noChain })).get(a.address)).toEqual({ state: 'not_linked' });
  });

  it('two keys linking the same address: the newest link is shown', async () => {
    const a = ownLink(5);
    const b = ownLink(6);
    // b signs a link for a's address with a's BCH key? It can't; so build a second Nostr key that a's BCH key also signed for.
    const sk2 = new Uint8Array(32).fill(7);
    const bchPriv = new Uint8Array(32).fill(105);
    const r = secp256k1.signMessageHashRecoverableCompact(bchPriv, messageHash(verificationText(npubEncode(getPublicKey(sk2)))));
    if (typeof r === 'string') throw new Error(r);
    const sig = binToBase64(flattenBinArray([Uint8Array.of(31 + r.recoveryId), r.signature]));
    const later = finalizeEvent({ kind: 10011, created_at: 300, tags: [['i', `bch:${a.address}`, sig]], content: '' }, sk2);
    const ids = await lookupIdentities([a.address, b.address], { query: relays([a.event, later, b.event]).query, readTx: noChain });
    expect(ids.get(a.address)).toMatchObject({ state: 'linked', pubkey: getPublicKey(sk2) });
    expect(ids.get(b.address)).toMatchObject({ state: 'linked', pubkey: getPublicKey(b.sk) });
  });

  it('a relay serving a forged event shows "not linked", not a badge', async () => {
    const forged = { ...P.event, sig: P.event.sig.replace(/^./, (c: string) => (c === '0' ? '1' : '0')) };
    const ids = await lookupIdentities([P.address], { query: relays([forged]).query, readTx: noChain });
    expect(ids.get(P.address)).toEqual({ state: 'not_linked' });
  });

  it('reads an on-chain proof from the chain; when the chain can’t be read the link is unchecked, not failed', async () => {
    const { query } = relays([T.event]);
    const txs = { [T.txid]: T.raw, ...T.sources };
    const ok = await lookupIdentities([T.address], { query, readTx: chain(txs) });
    expect(ok.get(T.address)).toMatchObject({ state: 'linked', proof: 'tx', pubkey: T.event.pubkey });
    const down = await lookupIdentities([T.address], { query, readTx: noChain });
    expect(down.get(T.address)).toEqual({ state: 'unchecked' });
    // A chain server that answers with some other transaction can't make it pass, nor make it look failed.
    const lying = await lookupIdentities([T.address], { query, readTx: chain({ ...txs, ...V.bitcoincashDialect.sources, [T.txid]: V.bitcoincashDialect.raw }) });
    expect(lying.get(T.address)).toEqual({ state: 'unchecked' });
  });

  it('reads each proof with the transactions it spends, and leaves out what can’t be read', async () => {
    const txs = { [T.txid]: T.raw, ...T.sources };
    expect(await readEvidence([T.txid], chain(txs))).toEqual({ [T.txid]: { raw: T.raw, sources: T.sources } });
    expect(await readEvidence([T.txid], chain({ [T.txid]: T.raw }))).toEqual({});
    expect(await readEvidence(['ab'.repeat(32)], chain({ ['ab'.repeat(32)]: 'zz' }))).toEqual({});
    // Uppercase hex from a server is fine; a source swapped for another transaction is not.
    expect(await readEvidence([T.txid], chain({ ...txs, [T.txid]: T.raw.toUpperCase() }))).toEqual({ [T.txid]: { raw: T.raw, sources: T.sources } });
    const [srcId] = Object.keys(T.sources);
    expect(await readEvidence([T.txid], chain({ ...txs, [srcId]: V.bitcoincashDialect.raw }))).toEqual({});
  });

  it('relay spam naming the address, arriving first, can’t push the real link out', async () => {
    const junk = (i: number, proof: string) =>
      finalizeEvent({ kind: 10011, created_at: 9_000_000_000 + i, tags: [['i', `bch:${P.address}`, proof]], content: '' }, new Uint8Array(32).fill(i + 40));
    // Forty authors with a made-up signature, and thirty whose "proof" is a transaction nobody can read.
    const badSig = Array.from({ length: 40 }, (_, i) => junk(i, P.event.tags[0][2]));
    const badTx = Array.from({ length: 30 }, (_, i) => junk(100 + i, `tx:${(i + 1).toString(16).padStart(64, '0')}`));
    const { query, asked } = relays([...badSig, ...badTx, P.event]);
    const ids = await lookupIdentities([P.address], { query, readTx: noChain });
    expect(asked[1].authors!.length).toBeLessThanOrEqual(MAX_AUTHORS_PER_ADDRESS);
    expect(asked[1].authors![0]).toBe(P.event.pubkey);
    expect(asked[1].authors).not.toContain(badSig[0].pubkey);
    expect(ids.get(P.address)).toMatchObject({ state: 'linked', pubkey: P.event.pubkey });
    // Without the real link, the unreadable "proofs" leave it unchecked: never linked, and never a false "not linked".
    const alone = await lookupIdentities([P.address], { query: relays([...badSig, ...badTx]).query, readTx: noChain });
    expect(alone.get(P.address)).toEqual({ state: 'unchecked' });
  });

  it('a hostile relay flooding the authors round with its own events can’t hide a revocation (no false "linked")', async () => {
    const k = ownLink(8);
    const revoked = finalizeEvent({ kind: 10011, created_at: 200, tags: [], content: '' }, k.sk);
    const x = new Uint8Array(32).fill(80);
    // Round 1: K's old claiming event, and the newest event of the relay's own key X, which claims the address with an
    // unreadable proof (that makes X an author the look-up follows).
    const xClaim = finalizeEvent({ kind: 10011, created_at: 5000, tags: [['i', `bch:${k.address}`, `tx:${'ab'.repeat(32)}`]], content: '' }, x);
    // Round 2: 350 events signed by X arrive before the honest relays' revocation.
    const flood = Array.from({ length: 350 }, (_, i) => finalizeEvent({ kind: 10011, created_at: 300 + i, tags: [], content: `${i}` }, x));
    let round = 0;
    const query: RelayQuery = async (f) => {
      round++;
      if (f['#i']) return { events: [k.event, xClaim], reached: 3 };
      if (f.authors) return { events: [...flood, revoked], reached: 3 };
      return { events: [], reached: 3 };
    };
    const ids = await lookupIdentities([k.address], { query, readTx: noChain });
    expect(round).toBeGreaterThanOrEqual(2);
    expect(ids.get(k.address)?.state).not.toBe('linked');
    expect(ids.get(k.address)).toEqual({ state: 'unchecked' }); // X's unreadable proof leaves it unchecked
  });

  it('forged "newer" events in an author’s name: a few are skipped, too many make it unchecked, never an older link passed off', async () => {
    const k = ownLink(9);
    const forge = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ ...finalizeEvent({ kind: 10011, created_at: 1000 + i, tags: [], content: '' }, k.sk), sig: 'ab'.repeat(64) }));
    const run = (forged: unknown[]) =>
      lookupIdentities([k.address], { query: async (f) => ({ events: f['#i'] ? [k.event] : f.authors ? forged.concat(k.event) : [], reached: 2 }), readTx: noChain });
    expect((await run(forge(MAX_EVENTS_PER_AUTHOR - 1))).get(k.address)).toMatchObject({ state: 'linked' });
    expect((await run(forge(MAX_EVENTS_PER_AUTHOR + 5))).get(k.address)).toEqual({ state: 'unchecked' });
  });

  it('more junk than a look-up checks, before the real link: unchecked, not "no link"', async () => {
    const junk = Array.from({ length: MAX_CHECKS + 5 }, (_, i) => ({
      id: (i + 1).toString(16).padStart(64, '0'),
      pubkey: 'cd'.repeat(32),
      created_at: 10,
      kind: 10011,
      tags: [['i', `bch:${P.address}`, 'H' + 'A'.repeat(87)]],
      content: '',
      sig: 'ef'.repeat(64),
    }));
    const ids = await lookupIdentities([P.address], { query: relays([...junk, P.event]).query, readTx: noChain });
    expect(ids.get(P.address)).toEqual({ state: 'unchecked' });
  });

  it('unsigned events claiming an on-chain proof can’t take a real author’s place', async () => {
    // More forged events than the author limit, each claiming the address with a transaction and none signed, arrive first.
    const forged = Array.from({ length: MAX_AUTHORS_PER_ADDRESS + 2 }, (_, i) => ({
      id: (i + 1).toString(16).padStart(64, '0'),
      pubkey: (i + 1).toString(16).padStart(64, 'a'),
      created_at: 9_000_000_000,
      kind: 10011,
      tags: [['i', `bch:${T.address}`, `tx:${(i + 7).toString(16).padStart(64, '0')}`]],
      content: '',
      sig: 'ef'.repeat(64),
    }));
    const ids = await lookupIdentities([T.address], { query: relays([...forged, T.event]).query, readTx: chain({ [T.txid]: T.raw, ...T.sources }) });
    expect(ids.get(T.address)).toMatchObject({ state: 'linked', pubkey: T.event.pubkey, proof: 'tx' });
  });

  it('a key linked to many Nostr keys can’t crowd out another address on the page', async () => {
    const staker = ownLink(10);
    const verifierPriv = new Uint8Array(32).fill(200);
    const vPub = secp256k1.derivePublicKeyCompressed(verifierPriv) as Uint8Array;
    const vAddress = encodeCashAddress({ prefix: 'bitcoincash', type: CashAddressType.p2pkh, payload: hash160(vPub) }).address;
    const many = Array.from({ length: MAX_AUTHORS_PER_ADDRESS + 3 }, (_, i) => {
      const sk = new Uint8Array(32).fill(120 + i);
      const r = secp256k1.signMessageHashRecoverableCompact(verifierPriv, messageHash(verificationText(npubEncode(getPublicKey(sk)))));
      if (typeof r === 'string') throw new Error(r);
      const sig = binToBase64(flattenBinArray([Uint8Array.of(31 + r.recoveryId), r.signature]));
      return finalizeEvent({ kind: 10011, created_at: 500 + i, tags: [['i', `bch:${vAddress}`, sig]], content: '' }, sk);
    });
    const ids = await lookupIdentities([vAddress, staker.address], { query: relays([...many, staker.event]).query, readTx: noChain });
    expect(ids.get(staker.address)).toMatchObject({ state: 'linked', pubkey: getPublicKey(staker.sk) });
    expect(ids.get(vAddress)).toMatchObject({ state: 'linked' });
  });

  it('a relay that sent a full page in the first round: no "not linked"', async () => {
    const query: RelayQuery = async (f) => (f['#i'] ? { events: [], reached: 2, full: true } : { events: [], reached: 2 });
    expect((await lookupIdentities([P.address], { query, readTx: noChain })).get(P.address)).toEqual({ state: 'unchecked' });
  });

  it('a full page in the authors round could hide a revocation: no "linked"', async () => {
    const k = ownLink(13);
    const query: RelayQuery = async (f) => (f['#i'] ? { events: [k.event], reached: 2 } : f.authors ? { events: [k.event], reached: 2, full: true } : { events: [], reached: 2 });
    expect((await lookupIdentities([k.address], { query, readTx: noChain })).get(k.address)).toEqual({ state: 'unchecked' });
  });

  it('a P2SH or garbage address is simply not linked, with no relay round', async () => {
    const { query, asked } = relays([P.event]);
    const p2sh = encodeCashAddress({ prefix: 'bitcoincash', type: CashAddressType.p2sh, payload: mainnetP2pkh(P.address)!.payload }).address;
    const ids = await lookupIdentities([p2sh, 'garbage'], { query, readTx: noChain });
    expect([...ids.values()]).toEqual([{ state: 'not_linked' }, { state: 'not_linked' }]);
    expect(asked).toHaveLength(0);
  });
});

describe('budgets: a wall card’s share', () => {
  it('a whole wall of cards costs no more than one look-up at PAGE_BUDGET', () => {
    const reads = (b: typeof PAGE_BUDGET) => b.proofTxs * (1 + b.proofInputs);
    expect(WALL_BADGES_MAX * WALL_BUDGET.checks).toBeLessThanOrEqual(PAGE_BUDGET.checks);
    expect(WALL_BADGES_MAX * WALL_BUDGET.events).toBeLessThanOrEqual(PAGE_BUDGET.events);
    expect(WALL_BADGES_MAX * reads(WALL_BUDGET)).toBeLessThanOrEqual(reads(PAGE_BUDGET));
    // Every claim in an author's newest event must pass: a card reads as many proofs as one event is checked by.
    expect(WALL_BUDGET.proofTxs).toBeGreaterThanOrEqual(MAX_TXS_PER_EVENT);
  });

  it('a card checks a genuine link whose newest event proves two addresses on chain', async () => {
    const L = V.twoTxProofs;
    const deps = () => ({ query: relays([L.event]).query, readTx: chain(L.txs) });
    expect((await lookupIdentities([L.address], deps(), WALL_BUDGET)).get(L.address)).toMatchObject({ state: 'linked', proof: 'tx', pubkey: L.event.pubkey });
    // With one proof read, the event's other claim stays unread, and an event counts only when every claim passes.
    expect((await lookupIdentities([L.address], deps(), { ...WALL_BUDGET, proofTxs: 1 })).get(L.address)).toEqual({ state: 'unchecked' });
  });

  it('asks each relay for at most the budget’s events', async () => {
    const k = ownLink(30);
    const wall = relays([k.event]);
    expect((await lookupIdentities([k.address], { query: wall.query, readTx: noChain }, WALL_BUDGET)).get(k.address)).toMatchObject({ state: 'linked' });
    expect(wall.asked[0]).toMatchObject({ '#i': expect.any(Array), limit: WALL_BUDGET.events });
    const page = relays([k.event]);
    await lookupIdentities([k.address], { query: page.query, readTx: noChain });
    expect(page.asked[0]).toMatchObject({ limit: PAGE_BUDGET.events });
  });

  it('stops after the budget’s claim checks: not fully checked, never "not linked"', async () => {
    const k = ownLink(31);
    // Claims of the address by another author come first (each fails the cheap check, and each counts); past
    // WALL_BUDGET.checks of them the wall card stops looking.
    const junk = Array.from({ length: WALL_BUDGET.checks + 1 }, (_, i) => ({
      ...k.event,
      pubkey: 'cd'.repeat(32),
      id: (i + 1).toString(16).padStart(64, '0'),
      sig: 'ab'.repeat(64),
    }));
    const events = [...junk, k.event];
    const card = await lookupIdentities([k.address], { query: relays(events).query, readTx: noChain }, WALL_BUDGET);
    expect(card.get(k.address)).toEqual({ state: 'unchecked' });
    const page = await lookupIdentities([k.address], { query: relays(events).query, readTx: noChain });
    expect(page.get(k.address)).toMatchObject({ state: 'linked', pubkey: getPublicKey(k.sk) });
  });

  it('reads at most the budget’s proof transactions, each spending at most its inputs', async () => {
    const D = V.bitcoincashDialect;
    const txs = { [T.txid]: T.raw, ...T.sources, [D.txid]: D.raw, ...D.sources };
    const both = () => ({ query: relays([T.event, D.event]).query, readTx: chain(txs) });
    const full = await lookupIdentities([T.address, D.address], both());
    expect([full.get(T.address)?.state, full.get(D.address)?.state]).toEqual(['linked', 'linked']);
    const one = await lookupIdentities([T.address, D.address], both(), { ...PAGE_BUDGET, proofTxs: 1 });
    expect([one.get(T.address)?.state, one.get(D.address)?.state].sort()).toEqual(['linked', 'unchecked']);
    // A proof spending more coins than the budget reads isn't read: unchecked, not failed. A genuine one fits a card's.
    expect((await lookupIdentities([T.address], both(), { ...WALL_BUDGET, proofInputs: 0 })).get(T.address)).toEqual({ state: 'unchecked' });
    expect((await lookupIdentities([T.address], both(), WALL_BUDGET)).get(T.address)).toMatchObject({ state: 'linked', proof: 'tx' });
    expect(await readEvidence([T.txid], chain(txs), 0)).toEqual({});
  });
});

describe('config', () => {
  it('takes wss:// relays from the env list and falls back to the defaults', () => {
    expect(parseRelays(undefined)).toEqual(DEFAULT_TAMBAT_RELAYS);
    expect(parseRelays('')).toEqual(DEFAULT_TAMBAT_RELAYS);
    expect(parseRelays(' wss://a.example , https://b.example, wss://a.example,javascript:alert(1)')).toEqual(['wss://a.example']);
    expect(parseRelays('ws://insecure.example')).toEqual(DEFAULT_TAMBAT_RELAYS);
    expect(tambatLookupUrl('npub1x y')).toMatch(/\/lookup\?q=npub1x%20y$/);
  });

  it('takes only an https:// Tambat URL and falls back to the default', () => {
    expect(parseTambatUrl(undefined)).toBe(DEFAULT_TAMBAT_URL);
    expect(parseTambatUrl('')).toBe(DEFAULT_TAMBAT_URL);
    expect(parseTambatUrl('   ')).toBe(DEFAULT_TAMBAT_URL);
    expect(parseTambatUrl('http://insecure.example')).toBe(DEFAULT_TAMBAT_URL);
    expect(parseTambatUrl('javascript:alert(1)')).toBe(DEFAULT_TAMBAT_URL);
    expect(parseTambatUrl('wss://relay.example')).toBe(DEFAULT_TAMBAT_URL);
    expect(parseTambatUrl('not a url')).toBe(DEFAULT_TAMBAT_URL);
    expect(parseTambatUrl('https://tambat.example/')).toBe('https://tambat.example');
    expect(parseTambatUrl(' https://tambat.example/path/ ')).toBe('https://tambat.example/path');
    expect(parseTambatUrl(DEFAULT_TAMBAT_URL)).toBe(DEFAULT_TAMBAT_URL);
  });

  it('names the relays as the defaults only when they are the defaults', () => {
    expect(relaysText(DEFAULT_TAMBAT_RELAYS)).toBe('the default public Nostr relays');
    expect(relaysText(parseRelays(undefined))).toBe('the default public Nostr relays');
    expect(relaysText(parseRelays('wss://relay.example'))).toBe('the Nostr relays this site is set to use');
    expect(relaysText(DEFAULT_TAMBAT_RELAYS.slice(1))).toBe('the Nostr relays this site is set to use');
  });

  it('keeps only the origin and path of a Tambat URL; a query, fragment, credentials or a fixed-up spelling is the default', () => {
    expect(parseTambatUrl('HTTPS://Tambat.Example/Path/')).toBe('https://tambat.example/Path');
    expect(parseTambatUrl('https://tambat.example:8443/x/')).toBe('https://tambat.example:8443/x');
    // A link resolves these against the page's own site; the URL parser alone accepts them.
    expect(parseTambatUrl('https:tambat.example')).toBe(DEFAULT_TAMBAT_URL);
    expect(parseTambatUrl('https:/tambat.example')).toBe(DEFAULT_TAMBAT_URL);
    // The look-up link appends its own query.
    expect(parseTambatUrl('https://tambat.example/?ref=x')).toBe(DEFAULT_TAMBAT_URL);
    expect(parseTambatUrl('https://tambat.example/#x')).toBe(DEFAULT_TAMBAT_URL);
    expect(parseTambatUrl('https://user:pass@tambat.example')).toBe(DEFAULT_TAMBAT_URL);
    expect(parseTambatUrl('https://user@tambat.example')).toBe(DEFAULT_TAMBAT_URL);
    expect(parseTambatUrl('https://:pass@tambat.example')).toBe(DEFAULT_TAMBAT_URL);
  });
});

/**
 * WebSocket stand-ins for relays: each REQ is answered from `answer(url, filter)` (up to the filter's limit), then EOSE,
 * after `delay(url)` ms. A relay that is `silent` for a filter accepts the REQ and never answers it.
 */
function fakeRelaySockets(
  answer: (url: string, filter: Filter) => unknown[],
  delay: (url: string) => number,
  silent: (url: string, filter: Filter) => boolean = () => false,
) {
  class FakeSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: ((ev: unknown) => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(public url: string) {
      setTimeout(() => {
        this.readyState = 1;
        this.onopen?.();
      }, 1);
    }
    send(raw: string) {
      const msg = JSON.parse(raw) as [string, string, Filter];
      if (msg[0] !== 'REQ') return;
      const [, sub, filter] = msg;
      if (silent(this.url, filter)) return;
      const events = answer(this.url, filter).slice(0, filter.limit ?? Number.POSITIVE_INFINITY);
      setTimeout(() => {
        for (const e of events) this.onmessage?.({ data: JSON.stringify(['EVENT', sub, e]) });
        this.onmessage?.({ data: JSON.stringify(['EOSE', sub]) });
      }, delay(this.url));
    }
    close() {
      this.readyState = 3;
    }
  }
  return FakeSocket as unknown as typeof WebSocket;
}

describe('relayPool: one relay can’t stand in for another', () => {
  const HOSTILE = 'wss://hostile.example';
  const HONEST = 'wss://honest.example';
  const run = async (answer: (hostile: boolean, filter: Filter) => unknown[], address: string) => {
    const socket = fakeRelaySockets((url, f) => answer(url.includes('hostile'), f), (url) => (url.includes('hostile') ? 2 : 30));
    const pool = relayPool([HOSTILE, HONEST], 2000, socket);
    try {
      return (await lookupIdentities([address], { query: pool.query, readTx: noChain })).get(address);
    } finally {
      pool.close();
    }
  };

  it('a forged copy of the revocation’s id, sent first by one relay, doesn’t hide the real revocation from another', async () => {
    const k = ownLink(14);
    const revoked = finalizeEvent({ kind: 10011, created_at: 200, tags: [], content: '' }, k.sk);
    const forged = { ...revoked, sig: 'ab'.repeat(64) };
    const ids = await run((hostile, f) => (f['#i'] ? [k.event] : f.authors ? (hostile ? [forged] : [k.event, revoked]) : []), k.address);
    expect(ids).toEqual({ state: 'not_linked' });
  });

  it('a forged copy of a live claim’s id, sent first by one relay, doesn’t hide the real claim from another', async () => {
    const k = ownLink(15);
    const forged = { ...k.event, sig: 'ab'.repeat(64) };
    const ids = await run((hostile, f) => (f['#i'] ? (hostile ? [forged] : [k.event]) : f.authors ? (hostile ? [forged] : [k.event]) : []), k.address);
    expect(ids).toMatchObject({ state: 'linked', pubkey: getPublicKey(k.sk) });
  });

  it('a relay that hits the filter’s limit counts as a full page', async () => {
    const k = ownLink(16);
    const junk = Array.from({ length: 600 }, (_, i) => ({ ...k.event, id: (i + 1).toString(16).padStart(64, '0'), sig: 'ab'.repeat(64) }));
    const ids = await run((hostile, f) => (f['#i'] ? (hostile ? junk : []) : []), k.address);
    expect(ids).toEqual({ state: 'unchecked' });
  });
});

describe('relayPool: a relay that doesn’t finish answering', () => {
  const A = 'wss://a.example';
  const B = 'wss://b.example';
  const run = async (answer: (url: string, filter: Filter) => unknown[], silent: (url: string, filter: Filter) => boolean, address: string) => {
    const pool = relayPool([A, B], 300, fakeRelaySockets(answer, () => 5, silent));
    try {
      return (await lookupIdentities([address], { query: pool.query, readTx: noChain })).get(address);
    } finally {
      pool.close();
    }
  };

  it('relays that connect but never finish the first round: unchecked, not "no link"', async () => {
    const k = ownLink(17);
    expect(await run(() => [k.event], () => true, k.address)).toEqual({ state: 'unchecked' });
  });

  it('no relay finishing the authors round: no "linked", since a revocation may be among what wasn’t sent', async () => {
    const k = ownLink(18);
    const ids = await run((_, f) => (f.kinds?.[0] === 10011 ? [k.event] : []), (_, f) => !!f.authors, k.address);
    expect(ids).toEqual({ state: 'unchecked' });
  });

  it('one relay that never answers doesn’t hold back another’s answer', async () => {
    const k = ownLink(19);
    const ids = await run((_, f) => (f.kinds?.[0] === 10011 ? [k.event] : []), (url) => url === A, k.address);
    expect(ids).toMatchObject({ state: 'linked', pubkey: getPublicKey(k.sk) });
  });
});

describe('relayPool: shared by look-ups', () => {
  /** Relays that answer every REQ with EOSE; `refuse` turns new connections away, `drop()` closes the open ones. */
  function switchableSockets() {
    const state = { refuse: false, open: [] as Array<{ readyState: number; onclose: ((ev: unknown) => void) | null }> };
    class SwitchSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = 0;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;
      onerror: ((ev?: unknown) => void) | null = null;
      constructor(public url: string) {
        setTimeout(() => {
          if (state.refuse) {
            this.readyState = 3;
            this.onerror?.({ message: 'refused' });
            this.onclose?.({ code: 1006 });
            return;
          }
          this.readyState = 1;
          state.open.push(this);
          this.onopen?.();
        }, 1);
      }
      send(raw: string) {
        const msg = JSON.parse(raw) as [string, string];
        if (msg[0] === 'REQ') setTimeout(() => this.onmessage?.({ data: JSON.stringify(['EOSE', msg[1]]) }), 1);
      }
      close() {
        this.readyState = 3;
      }
    }
    const drop = () => {
      for (const s of state.open.splice(0)) {
        s.readyState = 3;
        s.onclose?.({ code: 1006 });
      }
    };
    return { socket: SwitchSocket as unknown as typeof WebSocket, state, drop };
  }

  it('counts the relays each query reached, not every relay the pool ever reached', async () => {
    const f = switchableSockets();
    const pool = relayPool(['wss://a.example', 'wss://b.example'], 300, f.socket);
    try {
      expect(await pool.query({ kinds: [10011], limit: 1 })).toMatchObject({ reached: 2, answered: 2 });
      f.state.refuse = true;
      f.drop();
      await new Promise((r) => setTimeout(r, 5));
      expect(await pool.query({ kinds: [10011], limit: 1 })).toMatchObject({ reached: 0, answered: 0 });
    } finally {
      pool.close();
    }
  });
});

describe('relayPool: a relay that refuses or drops hasn’t answered', () => {
  /** Relays scripted per REQ: some events, then EOSE, a CLOSED reply, a dropped connection, or nothing. */
  function scriptedSockets(script: (url: string, filter: Filter) => { events?: unknown[]; then: 'eose' | 'closed' | 'drop' | 'silent' }) {
    class ScriptSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = 0;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;
      onerror: ((ev?: unknown) => void) | null = null;
      constructor(public url: string) {
        setTimeout(() => {
          this.readyState = 1;
          this.onopen?.();
        }, 1);
      }
      send(raw: string) {
        const msg = JSON.parse(raw) as [string, string, Filter];
        if (msg[0] !== 'REQ') return;
        const [, sub, filter] = msg;
        const s = script(this.url, filter);
        setTimeout(() => {
          for (const e of (s.events ?? []).slice(0, filter.limit ?? Number.POSITIVE_INFINITY)) this.onmessage?.({ data: JSON.stringify(['EVENT', sub, e]) });
          if (s.then === 'eose') this.onmessage?.({ data: JSON.stringify(['EOSE', sub]) });
          if (s.then === 'closed') this.onmessage?.({ data: JSON.stringify(['CLOSED', sub, 'rate-limited: slow down']) });
          if (s.then === 'drop') {
            this.readyState = 3;
            this.onclose?.({ code: 1006, reason: '' });
          }
        }, 5);
      }
      close() {
        this.readyState = 3;
      }
    }
    return ScriptSocket as unknown as typeof WebSocket;
  }
  const A = 'wss://a.example';
  const B = 'wss://b.example';
  const run = async (socket: typeof WebSocket, address: string) => {
    const pool = relayPool([A, B], 300, socket);
    try {
      return (await lookupIdentities([address], { query: pool.query, readTx: noChain })).get(address);
    } finally {
      pool.close();
    }
  };

  it('relays that refuse the request (CLOSED): unchecked, not "no link"', async () => {
    const k = ownLink(40);
    expect(await run(scriptedSockets(() => ({ then: 'closed' })), k.address)).toEqual({ state: 'unchecked' });
  });

  it('one relay refusing and the other never finishing: unchecked, not "no link"', async () => {
    const k = ownLink(41);
    expect(await run(scriptedSockets((url) => ({ then: url === A ? 'closed' : 'silent' })), k.address)).toEqual({ state: 'unchecked' });
  });

  it('a relay that drops the connection before it says it’s done: unchecked, not "no link"', async () => {
    const k = ownLink(42);
    expect(await run(scriptedSockets((url) => ({ then: url === A ? 'drop' : 'silent' })), k.address)).toEqual({ state: 'unchecked' });
  });

  it('one relay refusing doesn’t hide another’s answer', async () => {
    const k = ownLink(43);
    const sockets = scriptedSockets((url, f) => (url === A ? { then: 'closed' } : { events: f.kinds?.[0] === 10011 ? [k.event] : [], then: 'eose' }));
    expect(await run(sockets, k.address)).toMatchObject({ state: 'linked', pubkey: getPublicKey(k.sk) });
  });
});
