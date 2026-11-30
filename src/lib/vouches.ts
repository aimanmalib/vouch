// "My vouches": pledges this browser has opened as a verifier (from a /verify link).
// Listed vouches for a connected key are also fetched from the wall registry; this
// store is the only record of unlisted ones.
export interface SavedVouch {
  id: string;
  promise: string;
  stakeSats: string;
  deadline: number;
  deadlineAt?: number;
  contractAddress: string;
  network: 'chipnet' | 'mainnet';
  stakerPubkey: string;
  verifierPubkey: string;
  verifierPubkeys?: string[];
  threshold?: number;
  version?: 1 | 2;
  savedAt: number;
}

export const VOUCHES_KEY = 'vouch-vouches';
export const VOUCHES_EVENT = 'vouch-vouches-changed';

const HEX_ID = /^[0-9a-f]{32}$/;
const HEX_PUBKEY = /^0[23][0-9a-f]{64}$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const lowerHex = (v: unknown, re: RegExp) => (typeof v === 'string' && re.test(v.toLowerCase()) ? v.toLowerCase() : undefined);
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const finite = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

export function normalizeVouch(v: unknown): SavedVouch | null {
  if (!isObj(v)) return null;
  const id = lowerHex(v.id, HEX_ID);
  const stakerPubkey = lowerHex(v.stakerPubkey, HEX_PUBKEY);
  const verifierPubkey = lowerHex(v.verifierPubkey, HEX_PUBKEY);
  const contractAddress = str(v.contractAddress)?.trim();
  const network = v.network === 'chipnet' || v.network === 'mainnet' ? v.network : undefined;
  const deadline = typeof v.deadline === 'number' && Number.isSafeInteger(v.deadline) && v.deadline > 0 && v.deadline < 500_000_000 ? v.deadline : undefined;
  const stakeSats = typeof v.stakeSats === 'string' && /^\d+$/.test(v.stakeSats) ? v.stakeSats : undefined;
  if (!id || !stakerPubkey || !verifierPubkey || !contractAddress || !network || !deadline || !stakeSats) return null;
  const out: SavedVouch = {
    id,
    promise: str(v.promise)?.trim() || 'Untitled pledge',
    stakeSats,
    deadline,
    contractAddress,
    network,
    stakerPubkey,
    verifierPubkey,
    savedAt: finite(v.savedAt) ?? 0,
  };
  const deadlineAt = finite(v.deadlineAt);
  if (deadlineAt) out.deadlineAt = deadlineAt;
  if (v.version === 2 && Array.isArray(v.verifierPubkeys)) {
    const keys = v.verifierPubkeys.map((k) => lowerHex(k, HEX_PUBKEY)).filter((k): k is string => !!k);
    if (keys.length >= 1) {
      out.version = 2;
      out.verifierPubkeys = keys;
      out.verifierPubkey = keys.includes(out.verifierPubkey) ? out.verifierPubkey : keys[0];
    }
  }
  if (typeof v.threshold === 'number' && Number.isInteger(v.threshold) && v.threshold >= 1) out.threshold = v.threshold;
  return out;
}

export function parseVouches(raw: string | null): SavedVouch[] {
  try {
    const data: unknown = JSON.parse(raw ?? '[]');
    if (!Array.isArray(data)) return [];
    const seen = new Set<string>();
    const out: SavedVouch[] = [];
    for (const item of data) {
      const v = normalizeVouch(item);
      if (v && !seen.has(v.id)) {
        seen.add(v.id);
        out.push(v);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function readVouchesRaw(storage: Pick<Storage, 'getItem'>): string {
  return storage.getItem(VOUCHES_KEY) ?? '[]';
}

export function loadVouches(): SavedVouch[] {
  if (typeof window === 'undefined') return [];
  return parseVouches(readVouchesRaw(window.localStorage));
}

/** Remember a pledge this browser opened as a verifier. Idempotent per id (latest wins). */
export function rememberVouch(v: SavedVouch) {
  if (typeof window === 'undefined') return;
  const n = normalizeVouch(v);
  if (!n) return;
  const all = parseVouches(readVouchesRaw(window.localStorage)).filter((x) => x.id !== n.id);
  window.localStorage.setItem(VOUCHES_KEY, JSON.stringify([n, ...all]));
  window.dispatchEvent(new Event(VOUCHES_EVENT));
}

export function vouchesForKey(all: SavedVouch[], pubkey: string): SavedVouch[] {
  const k = pubkey.toLowerCase();
  return all.filter((v) => v.verifierPubkey === k || (v.verifierPubkeys ?? []).includes(k));
}
