// Tambat identity links (src/lib/tambat.ts): real links read from relays and the chain pass; each way a link can be
// forged, revoked or misread fails the check meant to catch it.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { npubEncode } from 'nostr-tools/nip19';
import {
  binToBase64,
  binToHex,
  CashAddressType,
  encodeCashAddress,
  encodeDataPush,
  encodeTransaction,
  flattenBinArray,
  generateSigningSerializationBCH,
  hash160,
  hash256,
  hashTransaction,
  hexToBin,
  secp256k1,
  utf8ToBin,
} from '@bitauth/libauth';
import {
  checkLink,
  checkTxProof,
  claimSpellings,
  claimsOf,
  eventValid,
  mainnetP2pkh,
  MAX_CLAIMS,
  MAX_EVENTS_PER_AUTHOR,
  MAX_PROOFS_PER_CLAIM,
  messageHash,
  profileName,
  proofTxids,
  recoverSigner,
  targetClaim,
  verificationText,
  type Event,
  type TxEvidence,
} from '@/lib/tambat';
import { shortNpub } from '@/lib/format';

const V = JSON.parse(readFileSync(new URL('./fixtures/tambat-links.json', import.meta.url), 'utf8'));
const P = V.paytacaMessage;
const T = V.otherClientTxAndMessage;
const D = V.bitcoincashDialect;
const payload = (a: string) => mainnetP2pkh(a)!.payload;
const evidence = (v: { txid: string; raw: string; sources: Record<string, string> }): Record<string, TxEvidence> => ({ [v.txid]: { raw: v.raw, sources: v.sources } });

// Keys of our own for what real data doesn't cover.
function bchKey(n: number) {
  const priv = new Uint8Array(32).fill(7);
  priv[31] = n;
  const pub = secp256k1.derivePublicKeyCompressed(priv) as Uint8Array;
  return { priv, pub, payload: hash160(pub), address: encodeCashAddress({ prefix: 'bitcoincash', type: CashAddressType.p2pkh, payload: hash160(pub) }).address };
}
const nostrKey = (n: number) => {
  const sk = new Uint8Array(32).fill(9);
  sk[31] = n;
  return { sk, pk: getPublicKey(sk) };
};
function signMessage(priv: Uint8Array, message: string, compressed = true) {
  const r = secp256k1.signMessageHashRecoverableCompact(priv, messageHash(message));
  if (typeof r === 'string') throw new Error(r);
  return binToBase64(flattenBinArray([Uint8Array.of((compressed ? 31 : 27) + r.recoveryId), r.signature]));
}
const link = (sk: Uint8Array, tags: string[][], createdAt = 1_800_000_000) => ({ ...finalizeEvent({ kind: 10011, created_at: createdAt, tags, content: '' }, sk) }) as Event;
/** A link from `bch` to `nostr`, signed the way Paytaca and Electron Cash sign. */
const messageLink = (bch: ReturnType<typeof bchKey>, nostr: ReturnType<typeof nostrKey>, at?: number) =>
  link(nostr.sk, [['i', `bch:${bch.address}`, signMessage(bch.priv, verificationText(npubEncode(nostr.pk)))]], at);

/** A proof transaction spending one P2PKH coin of `bch`, carrying `text` in OP_RETURN, signed with sighash `type`. */
function proofTx(bch: ReturnType<typeof bchKey>, text: string, type = 0x41, breakSignature = false) {
  const lock = Uint8Array.from([0x76, 0xa9, 0x14, ...bch.payload, 0x88, 0xac]);
  const source = { version: 2, inputs: [{ outpointTransactionHash: new Uint8Array(32), outpointIndex: 0, sequenceNumber: 0xffffffff, unlockingBytecode: Uint8Array.of(0x51) }], outputs: [{ lockingBytecode: lock, valueSatoshis: 10_000n }], locktime: 0 };
  const sourceHex = binToHex(encodeTransaction(source));
  const sourceId = hashTransaction(hexToBin(sourceHex));
  const tx = {
    version: 2,
    inputs: [{ outpointTransactionHash: hexToBin(sourceId), outpointIndex: 0, sequenceNumber: 0xffffffff, unlockingBytecode: new Uint8Array() as Uint8Array }],
    outputs: [{ lockingBytecode: flattenBinArray([Uint8Array.of(0x6a), encodeDataPush(utf8ToBin(text))]), valueSatoshis: 0n }, { lockingBytecode: lock, valueSatoshis: 9_000n }],
    locktime: 0,
  };
  const ser = generateSigningSerializationBCH({ inputIndex: 0, sourceOutputs: source.outputs, transaction: tx }, { coveredBytecode: lock, signingSerializationType: Uint8Array.of(type) });
  const sig = secp256k1.signMessageHashSchnorr(bch.priv, hash256(ser));
  if (typeof sig === 'string') throw new Error(sig);
  if (breakSignature) sig[10] ^= 1;
  tx.inputs[0].unlockingBytecode = flattenBinArray([encodeDataPush(flattenBinArray([sig, Uint8Array.of(type)])), encodeDataPush(bch.pub)]);
  const raw = binToHex(encodeTransaction(tx));
  return { txid: hashTransaction(hexToBin(raw)), raw, sources: { [sourceId]: sourceHex } };
}

describe('real links from relays and the chain', () => {
  it('a Paytaca signed-message link passes, for the mainnet address and for the same key on chipnet', () => {
    expect(eventValid(P.event)).toBe(true);
    const r = checkLink(payload(P.address), P.event.pubkey, [P.event]);
    expect(r).toEqual({ ok: true, pubkey: P.event.pubkey, npub: 'npub16lxyujttr050u2a884r0xszc7wjjfzqkyy0u7qlh9ghmswcdkf3sascsuz', createdAt: P.event.created_at, proof: 'message' });
    const chipnet = encodeCashAddress({ prefix: 'bchtest', type: CashAddressType.p2pkh, payload: payload(P.address) }).address;
    expect(checkLink(payload(chipnet), P.event.pubkey, [P.event]).ok).toBe(true);
  });

  it('another client’s link with an on-chain proof and a signed message passes once the proof transaction is read', () => {
    expect(proofTxids(T.event)).toEqual([T.txid]);
    expect(checkLink(payload(T.address), T.event.pubkey, [T.event])).toEqual({ ok: false, why: 'tx_unread' });
    expect(checkLink(payload(T.address), T.event.pubkey, [T.event], evidence(T))).toMatchObject({ ok: true, proof: 'tx' });
    // Its other claim is a signed message; every claim in the event has to pass, the proof transaction included.
    expect(checkLink(payload(T.messageAddress), T.event.pubkey, [T.event], evidence(T))).toMatchObject({ ok: true, proof: 'message' });
    expect(checkLink(payload(T.messageAddress), T.event.pubkey, [T.event])).toEqual({ ok: false, why: 'tx_unread' });
  });

  it('the bitcoincash: platform and a bare txid as the proof (another client’s spelling) pass', () => {
    expect(claimsOf(D.event)).toHaveLength(1);
    expect(checkLink(payload(D.address), D.event.pubkey, [D.event], evidence(D))).toMatchObject({ ok: true, proof: 'tx' });
  });

  it('a relay #i filter built from the address finds each spelling the real events use', () => {
    for (const v of [P, T, D]) {
      const tags = (v.event.tags as string[][]).filter((t) => t[0] === 'i').map((t) => t[1]);
      expect(tags.some((t) => claimSpellings(mainnetP2pkh(v.address)!.address).includes(t))).toBe(true);
    }
  });
});

describe('what must fail', () => {
  const bch = bchKey(1);
  const nostr = nostrKey(1);

  it('an event edited after signing, or with a broken signature, is not an event at all', () => {
    const e = messageLink(bch, nostr);
    expect(checkLink(bch.payload, nostr.pk, [e]).ok).toBe(true);
    expect(checkLink(bch.payload, nostr.pk, [{ ...e, content: 'edited' }])).toEqual({ ok: false, why: 'no_event' });
    expect(checkLink(bch.payload, nostr.pk, [{ ...e, sig: (e.sig[0] === '0' ? '1' : '0') + e.sig.slice(1) }])).toEqual({ ok: false, why: 'no_event' });
    expect(checkLink(bch.payload, nostr.pk, [{ ...e, created_at: 1.5 }])).toEqual({ ok: false, why: 'no_event' });
  });

  it('a newer event without the claim revokes it; an older one doesn’t; ties go to the lower id', () => {
    const old = messageLink(bch, nostr, 1_800_000_000);
    const revoke = link(nostr.sk, [], 1_800_000_100);
    expect(checkLink(bch.payload, nostr.pk, [old, revoke])).toEqual({ ok: false, why: 'not_claimed' });
    expect(checkLink(bch.payload, nostr.pk, [link(nostr.sk, [], 1_799_999_000), old]).ok).toBe(true);
    const a = messageLink(bch, nostr, 1_800_000_200);
    const b = link(nostr.sk, [['x', 'tie']], 1_800_000_200);
    const lower = a.id < b.id ? a : b;
    expect(checkLink(bch.payload, nostr.pk, [a, b]).ok).toBe(lower === a);
  });

  it('a signature made for another npub, by another key, or unreadable fails', () => {
    const other = nostrKey(2);
    const forOther = link(nostr.sk, [['i', `bch:${bch.address}`, signMessage(bch.priv, verificationText(npubEncode(other.pk)))]]);
    expect(checkLink(bch.payload, nostr.pk, [forOther])).toMatchObject({ ok: false, why: 'claim_failed' });
    const byOther = link(nostr.sk, [['i', `bch:${bch.address}`, signMessage(bchKey(2).priv, verificationText(npubEncode(nostr.pk)))]]);
    expect(checkLink(bch.payload, nostr.pk, [byOther])).toMatchObject({ ok: false, why: 'claim_failed' });
    expect(checkLink(bch.payload, nostr.pk, [link(nostr.sk, [['i', `bch:${bch.address}`, 'not base64!']])])).toMatchObject({ ok: false, why: 'claim_failed' });
  });

  it('only the asked author’s events count', () => {
    const e = messageLink(bch, nostr);
    expect(checkLink(bch.payload, nostrKey(3).pk, [e])).toEqual({ ok: false, why: 'no_event' });
  });

  it('the same key as BCH key and Nostr key is refused', () => {
    const k = bchKey(4);
    const pk = getPublicKey(k.priv);
    expect(pk).toBe(binToHex(k.pub.slice(1)));
    const e = link(k.priv, [['i', `bch:${k.address}`, signMessage(k.priv, verificationText(npubEncode(pk)))]]);
    expect(checkLink(k.payload, pk, [e])).toMatchObject({ ok: false, why: 'claim_failed', detail: expect.stringMatching(/same key/) });
  });

  it('every claim in the event must pass, as in Tambat’s own verifier', () => {
    const second = bchKey(5);
    const good = ['i', `bch:${bch.address}`, signMessage(bch.priv, verificationText(npubEncode(nostr.pk)))];
    const bad = ['i', `bch:${second.address}`, signMessage(bch.priv, verificationText(npubEncode(nostr.pk)))];
    expect(checkLink(bch.payload, nostr.pk, [link(nostr.sk, [good, bad])])).toMatchObject({ ok: false, why: 'claim_failed' });
    // A testnet claim is not a mainnet claim, and fails too, even signed by the right key.
    const testnet = encodeCashAddress({ prefix: 'bchtest', type: CashAddressType.p2pkh, payload: second.payload }).address;
    const signedTestnet = ['i', `bch:${testnet}`, signMessage(second.priv, verificationText(npubEncode(nostr.pk)))];
    expect(checkLink(bch.payload, nostr.pk, [link(nostr.sk, [good, signedTestnet])])).toMatchObject({ ok: false, why: 'claim_failed', detail: expect.stringMatching(/not a mainnet/) });
    expect(checkLink(bch.payload, nostr.pk, [link(nostr.sk, [good, ['i', `bch:${second.address}`, signedTestnet[2]]])]).ok).toBe(true);
    // So does an event with more claims than a person has wallets (each one costs a signature check).
    expect(checkLink(bch.payload, nostr.pk, [link(nostr.sk, Array.from({ length: MAX_CLAIMS + 1 }, () => good))])).toMatchObject({ ok: false, detail: expect.stringMatching(/more than/) });
    expect(checkLink(bch.payload, nostr.pk, [link(nostr.sk, Array.from({ length: MAX_CLAIMS }, () => good))]).ok).toBe(true);
    // A claim joining more proofs than a person writes fails; the limit itself passes.
    const sig = good[2];
    expect(checkLink(bch.payload, nostr.pk, [link(nostr.sk, [['i', good[1], Array(MAX_PROOFS_PER_CLAIM + 1).fill(sig).join('|')]])])).toMatchObject({ ok: false, why: 'claim_failed' });
    expect(checkLink(bch.payload, nostr.pk, [link(nostr.sk, [['i', good[1], Array(MAX_PROOFS_PER_CLAIM).fill(sig).join('|')]])]).ok).toBe(true);
    // `tx: <txid>` with a space isn't a txid, as in Tambat's own verifier.
    expect(checkLink(bch.payload, nostr.pk, [link(nostr.sk, [['i', good[1], `tx: ${'ab'.repeat(32)}`]])], { ['ab'.repeat(32)]: { raw: '', sources: {} } })).toMatchObject({ ok: false, why: 'claim_failed' });
    // Other platforms are not BCH claims and are ignored; `msg:` before a signature is allowed.
    expect(checkLink(bch.payload, nostr.pk, [link(nostr.sk, [['i', 'github:someone', 'gist'], ['i', good[1], `msg:${good[2]}`]])]).ok).toBe(true);
  });

  it('an uncompressed-key signature names the uncompressed key’s address, not this one', () => {
    const e = link(nostr.sk, [['i', `bch:${bch.address}`, signMessage(bch.priv, verificationText(npubEncode(nostr.pk)), false)]]);
    expect(checkLink(bch.payload, nostr.pk, [e])).toMatchObject({ ok: false, why: 'claim_failed' });
  });
});

describe('on-chain proofs', () => {
  const bch = bchKey(6);
  const nostr = nostrKey(6);
  const npub = npubEncode(nostr.pk);

  it('a proof signed over every output passes; the same proof with SIGHASH_NONE does not, though the VM accepts it', () => {
    const all = proofTx(bch, verificationText(npub), 0x41);
    expect(checkTxProof(all.txid, bch.payload, npub, all)).toHaveProperty('key');
    const e = link(nostr.sk, [['i', `bch:${bch.address}`, `tx:${all.txid}`]]);
    expect(checkLink(bch.payload, nostr.pk, [e], { [all.txid]: all })).toMatchObject({ ok: true, proof: 'tx' });
    // NONE leaves the outputs unsigned: anyone holding that signature could put another npub in the OP_RETURN.
    const none = proofTx(bch, verificationText(npub), 0x42);
    expect(checkTxProof(none.txid, bch.payload, npub, none)).toEqual({ error: expect.stringMatching(/every output/) });
  });

  it('wrong text, an edited transaction, a forged source or a missing source fail', () => {
    const p = proofTx(bch, verificationText(npub));
    expect(checkTxProof(p.txid, bch.payload, npubEncode(nostrKey(7).pk), p)).toEqual({ error: expect.stringMatching(/OP_RETURN/) });
    const edited = p.raw.slice(0, -10) + (p.raw.at(-10) === '0' ? '1' : '0') + p.raw.slice(-9);
    expect(checkTxProof(p.txid, bch.payload, npub, { ...p, raw: edited })).toEqual({ error: 'the transaction returned doesn’t hash to this txid' });
    // A source with the same outputs but other bytes (so another txid) is not the transaction the outpoint names.
    const [srcId, srcHex] = Object.entries(p.sources)[0];
    const lookalike = srcHex.replace(/0151/, '0152');
    expect(lookalike).not.toBe(srcHex);
    const unread = { error: 'an output this transaction spends couldn’t be read' };
    expect(checkTxProof(p.txid, bch.payload, npub, { ...p, sources: { [srcId]: lookalike } })).toEqual(unread);
    expect(checkTxProof(p.txid, bch.payload, npub, { ...p, sources: {} })).toEqual(unread);
    // Anyone can put a used public key in an input; only the virtual machine sees that its signature is no good.
    const forged = proofTx(bch, verificationText(npub), 0x41, true);
    expect(checkTxProof(forged.txid, bch.payload, npub, forged)).toEqual({ error: expect.stringMatching(/^the transaction doesn’t pass the BCH virtual machine/) });
    // A real proof for another address doesn't prove this one.
    expect(checkTxProof(T.txid, bch.payload, npubEncode(T.event.pubkey), { raw: T.raw, sources: T.sources })).toEqual({ error: expect.stringMatching(/no input/) });
  });
});

describe('the quick check before an event’s own signature', () => {
  it('the first signed message for the address decides: one recovery, however many claims and proofs', () => {
    const bch = bchKey(20);
    const nostr = nostrKey(20);
    const sig = signMessage(bch.priv, verificationText(npubEncode(nostr.pk)));
    // 20 claims x 4 proofs of a real signature, under a broken Nostr signature (relays can serve such an event).
    const tags = Array.from({ length: MAX_CLAIMS }, () => ['i', `bch:${bch.address}`, Array(MAX_PROOFS_PER_CLAIM).fill(sig).join('|')]);
    const e = { ...link(nostr.sk, tags), sig: 'ab'.repeat(64) };
    const spy = vi.spyOn(secp256k1, 'recoverPublicKeyCompressed');
    try {
      expect(targetClaim(e, bch.payload)).toBe('message');
      expect(spy).toHaveBeenCalledTimes(1);
      // A first signature that fails decides too: every proof must pass, so the event can't be a link for this key.
      const other = signMessage(bchKey(21).priv, verificationText(npubEncode(nostr.pk)));
      const e2 = { ...link(nostr.sk, [['i', `bch:${bch.address}`, `${other}|${sig}`]]), sig: 'ab'.repeat(64) };
      spy.mockClear();
      expect(targetClaim(e2, bch.payload)).toBeNull();
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('signed messages, names and helpers', () => {
  it('recovers the signer of a message and refuses garbage', () => {
    const k = bchKey(9);
    expect(binToHex(recoverSigner('hello', signMessage(k.priv, 'hello'))!)).toBe(binToHex(k.pub));
    expect(recoverSigner('hello', 'AAAA')).toBeNull();
    expect(recoverSigner('hello', '')).toBeNull();
  });

  it('takes the newest valid profile’s display name, tidied and cut; forged or other keys’ profiles are ignored', () => {
    const n = nostrKey(10);
    const profile = (content: string, at: number, sk = n.sk) => finalizeEvent({ kind: 0, created_at: at, tags: [], content }, sk);
    const older = profile(JSON.stringify({ name: 'old' }), 1);
    const newer = profile(JSON.stringify({ name: 'miguel', display_name: '  Miguel‮ (StrungSafe)\n ' }), 2);
    expect(profileName([older, newer], n.pk)).toBe('Miguel (StrungSafe)');
    const forged = { ...profile(JSON.stringify({ name: 'Satoshi' }), 3), sig: newer.sig };
    expect(profileName([older, newer, forged], n.pk)).toBe('Miguel (StrungSafe)');
    expect(profileName([profile(JSON.stringify({ name: 'Someone else' }), 9, nostrKey(11).sk)], n.pk)).toBeUndefined();
    expect(profileName([profile('not json', 4)], n.pk)).toBeUndefined();
    expect([...profileName([profile(JSON.stringify({ name: 'x'.repeat(100) }), 5)], n.pk)!]).toHaveLength(40);
    // Forged newer profiles: a few are skipped; more than an author's limit and no name is shown rather than an old one.
    const forged2 = (k: number) => Array.from({ length: k }, (_, i) => ({ ...profile(JSON.stringify({ name: 'Satoshi' }), 100 + i), sig: newer.sig }));
    expect(profileName([newer, ...forged2(MAX_EVENTS_PER_AUTHOR - 1)], n.pk)).toBe('Miguel (StrungSafe)');
    expect(profileName([newer, ...forged2(MAX_EVENTS_PER_AUTHOR + 1)], n.pk)).toBeUndefined();
  });

  it('reads any network’s P2PKH address as its mainnet form, and nothing else', () => {
    const k = bchKey(12);
    const chipnet = encodeCashAddress({ prefix: 'bchtest', type: CashAddressType.p2pkh, payload: k.payload }).address;
    expect(mainnetP2pkh(chipnet)?.address).toBe(k.address);
    expect(mainnetP2pkh(k.address.split(':')[1])?.address).toBe(k.address);
    expect(mainnetP2pkh(encodeCashAddress({ prefix: 'bitcoincash', type: CashAddressType.p2sh, payload: k.payload }).address)).toBeNull();
    expect(mainnetP2pkh('nonsense')).toBeNull();
    expect(shortNpub('npub1' + 'q'.repeat(58))).toBe('npub1qqqqq…qqqqqq');
  });
});
