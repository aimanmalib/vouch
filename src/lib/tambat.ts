// Tambat identity links: pure checks, no network (src/lib/tambatLookup.ts finds the data).
//
// A Tambat link (NIP-39; protocol and reference verifier: https://github.com/aimanmalib/tambat, MIT) is a Nostr kind
// 10011 event carrying ["i", "bch:<cashaddr>", "<proof>"]. The proof shows that the key behind the BCH address agreed:
//   - a Bitcoin signed message of the NIP-39 text "Verifying that I control the following Nostr public key: <npub>"
//     (Paytaca, Electron Cash "Sign message"), or
//   - "tx:<txid>": a transaction that spends from the address and carries that text in an OP_RETURN output (wallets
//     that sign transactions but not messages, such as WizardConnect wallets).
// Relays and chain servers are untrusted, so everything they return is checked here again: the event id and BIP-340
// signature, that it is the author's newest kind 10011 event (a newer one without the claim is how a link is revoked),
// every claim's proof, and that the BCH key and the Nostr key are different keys. A link counts only when every claim
// in that event passes, as in Tambat's own verifier. Tambat's look-up also reads links committed or revoked on chain,
// which these checks don't, and Tambat has no caps on claims and proofs; the README's Known limits list both.
import {
  base64ToBin,
  bigIntToCompactUint,
  binToHex,
  CashAddressType,
  createVirtualMachineBCH,
  decodeAuthenticationInstructions,
  decodeCashAddress,
  decodeTransaction,
  encodeCashAddress,
  flattenBinArray,
  hash160,
  hash256,
  hashTransaction,
  hexToBin,
  secp256k1,
  utf8ToBin,
  type Output,
  type RecoveryId,
} from '@bitauth/libauth';
import { verifyEvent, type Event } from 'nostr-tools/pure';
import { npubEncode } from 'nostr-tools/nip19';

export type { Event };

/** NIP-39 identity event kind. */
export const LINK_KIND = 10011;
/** Platforms an `i` tag names a BCH address under: `bch:` (the NIP-39 draft) and `bitcoincash:` (some clients). */
const PLATFORMS = ['bch', 'bitcoincash'] as const;
/** Proof transactions with more inputs than this aren't read (each input is one more chain read); they stay unchecked. */
export const MAX_PROOF_INPUTS = 20;
/** An event with more BCH claims than this fails: a person links a few wallets, and each claim costs a signature check. */
export const MAX_CLAIMS = 20;
/** A claim may join this many proofs with `|`; one with more fails. */
export const MAX_PROOFS_PER_CLAIM = 4;
/**
 * Events of one author looked at, newest first, to find its newest valid one. Forged events can't make a look-up check
 * more than this; when none of them is valid and there were more, the author's newest event is unknown.
 */
export const MAX_EVENTS_PER_AUTHOR = 20;
/** Nostr profile names are cut to this many characters. */
export const NAME_SHOWN_MAX = 40;

const HEX64 = /^[0-9a-f]{64}$/;
const HEX = /^(?:[0-9a-f]{2})+$/;

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** The exact text NIP-39 asks the BCH key to sign (or a proof transaction to carry). */
export const verificationText = (npub: string) => `Verifying that I control the following Nostr public key: ${npub}`;

// --- addresses ---------------------------------------------------------------------------------------------------

/**
 * The mainnet form of a P2PKH CashAddr on any network (a bare address is read as mainnet), with its 20-byte key hash,
 * or null. Links name mainnet addresses; a chipnet address with the same hash belongs to the same key.
 */
export function mainnetP2pkh(address: string): { address: string; payload: Uint8Array } | null {
  const a = address.trim().toLowerCase();
  const d = decodeCashAddress(a.includes(':') ? a : `bitcoincash:${a}`);
  if (typeof d === 'string' || d.type !== CashAddressType.p2pkh || d.payload.length !== 20) return null;
  return { address: encodeCashAddress({ prefix: 'bitcoincash', type: CashAddressType.p2pkh, payload: d.payload }).address, payload: d.payload };
}

/** Every spelling of a mainnet address in an `i` tag (with and without its prefix, under both platforms), for a relay `#i` filter. */
export function claimSpellings(mainnetAddress: string): string[] {
  const bare = mainnetAddress.slice(mainnetAddress.indexOf(':') + 1);
  return PLATFORMS.flatMap((p) => [`${p}:${mainnetAddress}`, `${p}:${bare}`]);
}

/** A claim's key hash: the address must be mainnet P2PKH, written `q…` (the checksum covers the prefix) or `bitcoincash:q…`. */
function claimPayload(address: string): Uint8Array | null {
  const a = address.trim().toLowerCase();
  const d = decodeCashAddress(a.includes(':') ? a : `bitcoincash:${a}`);
  if (typeof d === 'string' || d.prefix !== 'bitcoincash' || d.type !== CashAddressType.p2pkh || d.payload.length !== 20) return null;
  return d.payload;
}

// --- events ------------------------------------------------------------------------------------------------------

/** NIP-01 shape: hex id, pubkey and sig, integer created_at and kind, string content, tags as lists of strings. */
export function isEventShape(v: unknown): v is Event {
  const e = v as Partial<Event> | null;
  return (
    !!e &&
    typeof e === 'object' &&
    typeof e.id === 'string' &&
    HEX64.test(e.id) &&
    typeof e.pubkey === 'string' &&
    HEX64.test(e.pubkey) &&
    typeof e.sig === 'string' &&
    /^[0-9a-f]{128}$/.test(e.sig) &&
    Number.isInteger(e.created_at) &&
    Number.isInteger(e.kind) &&
    typeof e.content === 'string' &&
    Array.isArray(e.tags) &&
    e.tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === 'string'))
  );
}

/** Only the NIP-01 fields, so a "verified" marker some library cached on the object is never trusted. */
const plain = (e: Event): Event => ({ id: e.id, pubkey: e.pubkey, created_at: e.created_at, kind: e.kind, tags: e.tags.map((t) => [...t]), content: e.content, sig: e.sig });

/** A NIP-01 event whose id is the hash of its fields and whose BIP-340 signature verifies. */
export function eventValid(v: unknown): v is Event {
  return isEventShape(v) && verifyEvent(plain(v));
}

/** NIP-01 replaceable ordering: the newer created_at wins; on a tie, the lower id. */
export const isNewer = (a: Pick<Event, 'created_at' | 'id'>, b: Pick<Event, 'created_at' | 'id'>) => a.created_at > b.created_at || (a.created_at === b.created_at && a.id < b.id);

// --- claims and proofs -------------------------------------------------------------------------------------------

type Proof = { form: 'message'; signature: string } | { form: 'tx'; txid: string };

export interface Claim {
  /** The address as written in the tag. */
  address: string;
  /** Its key hash, or null when it isn't a mainnet P2PKH address (the claim then fails). */
  payload: Uint8Array | null;
  /** One proof, or several joined by `|`; every one must pass. */
  proofs: Proof[];
}

/** `tx:<txid>` or a bare 64-hex txid is an on-chain proof; anything else (optionally `msg:`) is a base64 signed message. */
function parseProof(value: string): Proof {
  const v = value.trim();
  if (HEX64.test(v)) return { form: 'tx', txid: v };
  if (v.toLowerCase().startsWith('tx:')) return { form: 'tx', txid: v.slice(3).toLowerCase() };
  if (v.startsWith('msg:')) return { form: 'message', signature: v.slice(4) };
  return { form: 'message', signature: v };
}

const parsed = new WeakMap<Event, Claim[] | null>();
const TOO_MANY = `more than ${MAX_CLAIMS} claims, or more than ${MAX_PROOFS_PER_CLAIM} proofs in one claim`;

/**
 * The BCH claims of an event: `i` tags under `bch:` or `bitcoincash:`; other platforms (github:, twitter:…) are ignored.
 * null when it has more claims (MAX_CLAIMS) or a claim more proofs (MAX_PROOFS_PER_CLAIM) than a person writes: such an
 * event isn't checked, and it can't link anything. Read once per event object.
 */
export function claimsOf(event: Event): Claim[] | null {
  const known = parsed.get(event);
  if (known !== undefined) return known;
  let out: Claim[] | null = [];
  for (const tag of event.tags) {
    if (tag[0] !== 'i' || typeof tag[1] !== 'string') continue;
    const name = PLATFORMS.find((p) => tag[1].startsWith(`${p}:`));
    if (!name) continue;
    const proofs = (tag[2] ?? '').split('|');
    if (out.length === MAX_CLAIMS || proofs.length > MAX_PROOFS_PER_CLAIM) {
      out = null;
      break;
    }
    const address = tag[1].slice(name.length + 1);
    out.push({ address, payload: claimPayload(address), proofs: proofs.map(parseProof) });
  }
  parsed.set(event, out);
  return out;
}

/** Txids of the on-chain proofs in an event, to read from the chain before `checkLink`. */
export const proofTxids = (event: Event) =>
  [...new Set((claimsOf(event) ?? []).flatMap((c) => c.proofs.flatMap((p) => (p.form === 'tx' && HEX64.test(p.txid) ? [p.txid] : []))))];

const MAGIC = utf8ToBin('Bitcoin Signed Message:\n');

/** Double SHA-256 of the Bitcoin signed-message preimage: 0x18 | "Bitcoin Signed Message:\n" | CompactSize(length) | message. */
export function messageHash(message: string): Uint8Array {
  const body = utf8ToBin(message);
  return hash256(flattenBinArray([bigIntToCompactUint(BigInt(MAGIC.length)), MAGIC, bigIntToCompactUint(BigInt(body.length)), body]));
}

/** The public key that made a base64 signed message (65 bytes: header, r, s), or null when it can't be recovered. */
export function recoverSigner(message: string, signatureBase64: string): Uint8Array | null {
  const text = signatureBase64.trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null;
  const bytes = base64ToBin(text);
  if (bytes.length !== 65) return null;
  const header = bytes[0];
  if (header < 27 || header > 34) return null;
  const recoveryId = ((header - 27) & 3) as RecoveryId;
  const compact = bytes.slice(1);
  const hash = messageHash(message);
  const key = header >= 31 ? secp256k1.recoverPublicKeyCompressed(compact, recoveryId, hash) : secp256k1.recoverPublicKeyUncompressed(compact, recoveryId, hash);
  return typeof key === 'string' ? null : key;
}

/** A proof transaction and every transaction whose outputs it spends, as raw hex keyed by txid. */
export interface TxEvidence {
  raw: string;
  sources: Record<string, string>;
}

/** OP_RETURN followed only by data pushes, one of which is exactly `text` (a client may push its own tag first). */
function carriesText(lock: Uint8Array, text: Uint8Array): boolean {
  if (lock[0] !== 0x6a) return false;
  const pushes = decodeAuthenticationInstructions(lock.slice(1));
  if (pushes.some((i) => 'malformed' in i || !('data' in i))) return false;
  return pushes.some((i) => 'data' in i && same(i.data, text));
}

/** `<signature> <public key>`: the key and the signature's sighash byte, or null for any other unlocking shape. */
function p2pkhUnlock(unlocking: Uint8Array): { key: Uint8Array; sighash: number } | null {
  const sigLength = unlocking[0];
  if (sigLength === undefined || sigLength < 2 || sigLength > 75) return null;
  const at = 1 + sigLength;
  const keyLength = unlocking[at];
  if (keyLength !== 33 && keyLength !== 65) return null;
  if (unlocking.length !== at + 1 + keyLength) return null;
  return { key: unlocking.slice(at + 1), sighash: unlocking[sigLength] };
}

let vm: ReturnType<typeof createVirtualMachineBCH> | null = null;

const readTx = (hex: string | undefined) => {
  const h = hex?.toLowerCase();
  if (!h || !HEX.test(h)) return null;
  const tx = decodeTransaction(hexToBin(h));
  return typeof tx === 'string' ? null : { tx, id: hashTransaction(hexToBin(h)) };
};

/**
 * Checks an on-chain proof: the transaction hashes to `txid`; every output it spends comes from a transaction that hashes
 * to its outpoint; an input spends a P2PKH output of the claimed address with that address's key and signs every output
 * (base type SIGHASH_ALL, so nobody can reuse the signature under another OP_RETURN); the whole transaction passes the
 * BCH virtual machine; and one output is OP_RETURN with the verification text for `npub`. Returns the BCH key or why not.
 */
export function checkTxProof(txid: string, payload: Uint8Array, npub: string, evidence: TxEvidence): { key: Uint8Array } | { error: string } {
  if (!HEX64.test(txid)) return { error: `${txid} is not a transaction id` };
  const proof = readTx(evidence.raw);
  if (!proof) return { error: 'the proof transaction can’t be read' };
  if (proof.id !== txid) return { error: 'the transaction returned doesn’t hash to this txid' };
  if (proof.tx.inputs.length > MAX_PROOF_INPUTS) return { error: 'the proof transaction has too many inputs to check' };
  const sourceOutputs: Output[] = [];
  for (const input of proof.tx.inputs) {
    const outpoint = binToHex(input.outpointTransactionHash);
    const source = readTx(evidence.sources[outpoint]);
    const spent = source && source.id === outpoint ? source.tx.outputs[input.outpointIndex] : undefined;
    if (!spent) return { error: 'an output this transaction spends couldn’t be read' };
    sourceOutputs.push(spent);
  }
  const lock = Uint8Array.from([0x76, 0xa9, 0x14, ...payload, 0x88, 0xac]);
  let key: Uint8Array | undefined;
  for (let i = 0; i < proof.tx.inputs.length && !key; i++) {
    const u = p2pkhUnlock(proof.tx.inputs[i].unlockingBytecode);
    if (u && (u.sighash & 0x1f) === 0x01 && same(sourceOutputs[i].lockingBytecode, lock) && same(hash160(u.key), payload)) key = u.key;
  }
  if (!key) return { error: 'no input spends from the address with a signature over every output' };
  vm ??= createVirtualMachineBCH(true);
  const valid = vm.verify({ transaction: proof.tx, sourceOutputs });
  if (valid !== true) return { error: `the transaction doesn’t pass the BCH virtual machine: ${String(valid)}` };
  const text = utf8ToBin(verificationText(npub));
  if (!proof.tx.outputs.some((o) => carriesText(o.lockingBytecode, text))) return { error: `no OP_RETURN output carries the text for ${npub}` };
  return { key };
}

// --- the verdict -------------------------------------------------------------------------------------------------

export type LinkCheck =
  | { ok: true; pubkey: string; npub: string; createdAt: number; proof: 'message' | 'tx' }
  | { ok: false; why: 'no_event' | 'unknown' | 'not_claimed' | 'claim_failed' | 'tx_unread'; detail?: string };

/**
 * The newest valid event of `pubkey` and `kind` among `events` (unverified input). Only the MAX_EVENTS_PER_AUTHOR newest
 * are checked, newest first: null when none of them is valid and there were no more, undefined when there were more (so
 * the newest valid event is unknown, never an older one taken for it).
 */
export function newestValid(events: unknown[], pubkey: string, kind: number): Event | null | undefined {
  const mine = events.filter((e): e is Event => isEventShape(e) && e.pubkey === pubkey && e.kind === kind);
  mine.sort((a, b) => (isNewer(a, b) ? -1 : isNewer(b, a) ? 1 : 0));
  for (const e of mine.slice(0, MAX_EVENTS_PER_AUTHOR)) if (verifyEvent(plain(e))) return e;
  return mine.length > MAX_EVENTS_PER_AUTHOR ? undefined : null;
}

export type ClaimsCheck = { ok: true; byTx: Uint8Array[] } | { ok: false; why: 'claim_failed' | 'tx_unread'; detail?: string };

/**
 * Checks every BCH claim of a valid event, whichever address is asked about (a link counts only when all of its claims
 * pass). `txs` holds what the chain returned for each proof txid; a proof whose txid is missing there wasn't read, and the
 * result is then `tx_unread`, neither passed nor failed. On success, `byTx` lists the key hashes proven by a transaction.
 */
export function checkClaims(event: Event, txs: Record<string, TxEvidence> = {}): ClaimsCheck {
  const claims = claimsOf(event);
  if (!claims) return { ok: false, why: 'claim_failed', detail: TOO_MANY };
  const npub = npubEncode(event.pubkey);
  const text = verificationText(npub);
  const separate = (key: Uint8Array) => binToHex(key.slice(1, 33)) !== event.pubkey;
  const byTx: Uint8Array[] = [];
  let unread = false;
  for (const c of claims) {
    if (!c.payload) return { ok: false, why: 'claim_failed', detail: `${c.address} is not a mainnet P2PKH address` };
    for (const p of c.proofs) {
      let key: Uint8Array | null;
      if (p.form === 'message') {
        key = recoverSigner(text, p.signature);
        if (!key) return { ok: false, why: 'claim_failed', detail: 'a BCH signature can’t be read' };
        if (!same(hash160(key), c.payload)) return { ok: false, why: 'claim_failed', detail: `${c.address} didn’t sign for ${npub}` };
      } else {
        if (!HEX64.test(p.txid)) return { ok: false, why: 'claim_failed', detail: `${p.txid} is not a transaction id` };
        const evidence = txs[p.txid];
        if (!evidence) {
          unread = true;
          continue;
        }
        const r = checkTxProof(p.txid, c.payload, npub, evidence);
        if ('error' in r) return { ok: false, why: 'claim_failed', detail: r.error };
        key = r.key;
        byTx.push(c.payload);
      }
      if (!separate(key)) return { ok: false, why: 'claim_failed', detail: 'the BCH key and the Nostr key are the same key' };
    }
  }
  return unread ? { ok: false, why: 'tx_unread' } : { ok: true, byTx };
}

/**
 * A quick look at the claim for `target` alone (the event's own signature isn't checked here). The first signed message
 * for it decides, since every proof must pass: 'message' when it checks out, null when it doesn't. Otherwise 'tx' when
 * the claim rests on a transaction not read yet, or null when it can't be a link for this key. At most one BCH
 * signature recovery, so relay spam that names an address costs little; `checkClaims` checks every claim and proof of
 * the author's newest event afterwards.
 */
export function targetClaim(event: Event, target: Uint8Array): 'message' | 'tx' | null {
  let form: 'message' | 'tx' | null = null;
  for (const c of claimsOf(event) ?? []) {
    if (!c.payload || !same(c.payload, target)) continue;
    for (const p of c.proofs) {
      if (p.form === 'tx') {
        if (!HEX64.test(p.txid)) return null;
        form = 'tx';
        continue;
      }
      const key = recoverSigner(verificationText(npubEncode(event.pubkey)), p.signature);
      return key && same(hash160(key), target) && binToHex(key.slice(1, 33)) !== event.pubkey ? 'message' : null;
    }
  }
  return form;
}

/** Does this event (its author's newest valid one) link the key hash `target`, given its claims' check? */
export function linkVerdict(target: Uint8Array, event: Event, check: ClaimsCheck): LinkCheck {
  const list = claimsOf(event);
  if (!list) return { ok: false, why: 'claim_failed', detail: TOO_MANY };
  // A newer event without the claim replaces the older one: that is how a link is revoked.
  if (!list.some((c) => c.payload && same(c.payload, target))) return { ok: false, why: 'not_claimed' };
  if (!check.ok) return check;
  return { ok: true, pubkey: event.pubkey, npub: npubEncode(event.pubkey), createdAt: event.created_at, proof: check.byTx.some((p) => same(p, target)) ? 'tx' : 'message' };
}

/**
 * Is the address with key hash `target` linked to the Nostr key `pubkey`? `events` are what relays returned (any order,
 * unverified); the author's newest valid kind 10011 event decides, and every claim in it must pass (`checkClaims`).
 */
export function checkLink(target: Uint8Array, pubkey: string, events: unknown[], txs: Record<string, TxEvidence> = {}): LinkCheck {
  const event = newestValid(events, pubkey, LINK_KIND);
  if (event === undefined) return { ok: false, why: 'unknown' };
  if (!event) return { ok: false, why: 'no_event' };
  return linkVerdict(target, event, checkClaims(event, txs));
}

/**
 * The name a Nostr key gives itself in its newest valid kind 0 profile (`display_name`, else `name`), tidied: control,
 * zero-width and bidi characters removed, whitespace collapsed, cut to NAME_SHOWN_MAX characters. Self-chosen, so it is
 * only ever shown next to the npub.
 */
export function profileName(events: unknown[], pubkey: string): string | undefined {
  const best = newestValid(events, pubkey, 0);
  if (!best) return undefined;
  let meta: Record<string, unknown>;
  try {
    meta = JSON.parse(best.content) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (!meta || typeof meta !== 'object') return undefined;
  const raw = [meta.display_name, meta.displayName, meta.name].find((v) => typeof v === 'string' && v.trim());
  if (typeof raw !== 'string') return undefined;
  const s = raw
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = [...s];
  if (!chars.length) return undefined;
  return chars.length > NAME_SHOWN_MAX ? `${chars.slice(0, NAME_SHOWN_MAX - 1).join('')}…` : s;
}
