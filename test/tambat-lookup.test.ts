// Identity look-up (src/lib/tambatLookup.ts) against fake relays and a fake chain: which rounds it asks, and what it
// shows when relays are down, a link was revoked, a relay serves a forgery, or an on-chain proof can't be read.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { npubEncode } from 'nostr-tools/nip19';
import type { Filter } from 'nostr-tools/filter';
import { binToBase64, CashAddressType, encodeCashAddress, flattenBinArray, hash160, secp256k1 } from '@bitauth/libauth';
import { lookupIdentities, readEvidence, MAX_AUTHORS, type RelayQuery, type TxReader } from '@/lib/tambatLookup';
import { parseRelays, DEFAULT_TAMBAT_RELAYS, tambatLookupUrl } from '@/lib/config';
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

  it('says unreachable, not "not linked", when no relay answers', async () => {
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
    expect(asked[1].authors!.length).toBeLessThanOrEqual(MAX_AUTHORS);
    expect(asked[1].authors![0]).toBe(P.event.pubkey);
    expect(asked[1].authors).not.toContain(badSig[0].pubkey);
    expect(ids.get(P.address)).toMatchObject({ state: 'linked', pubkey: P.event.pubkey });
    // Without the real link, the unreadable "proofs" leave it unchecked: never linked, and never a false "not linked".
    const alone = await lookupIdentities([P.address], { query: relays([...badSig, ...badTx]).query, readTx: noChain });
    expect(alone.get(P.address)).toEqual({ state: 'unchecked' });
  });

  it('a P2SH or garbage address is simply not linked, with no relay round', async () => {
    const { query, asked } = relays([P.event]);
    const p2sh = encodeCashAddress({ prefix: 'bitcoincash', type: CashAddressType.p2sh, payload: mainnetP2pkh(P.address)!.payload }).address;
    const ids = await lookupIdentities([p2sh, 'garbage'], { query, readTx: noChain });
    expect([...ids.values()]).toEqual([{ state: 'not_linked' }, { state: 'not_linked' }]);
    expect(asked).toHaveLength(0);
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
});
