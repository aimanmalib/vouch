'use client';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { useWallet } from '@/components/WalletProvider';
import { ConnectWallet } from '@/components/ConnectWallet';
import { useNetwork } from '@/lib/useNetwork';
import { networkLabel, NETWORKS, type BchNetwork } from '@/lib/network';
import { vouchesForKey, type SavedVouch, VOUCHES_EVENT, readVouchesRaw, parseVouches } from '@/lib/vouches';
import { fetchVouchesFor } from '@/lib/wallActions';
import type { WallCard } from '@/lib/wall';
import { formatBch, formatDateTime } from '@/lib/format';

function subscribe(cb: () => void) {
  window.addEventListener('storage', cb);
  window.addEventListener(VOUCHES_EVENT, cb);
  return () => {
    window.removeEventListener('storage', cb);
    window.removeEventListener(VOUCHES_EVENT, cb);
  };
}

function useLocalVouches(): SavedVouch[] | null {
  const raw = useSyncExternalStore(subscribe, () => readVouchesRaw(window.localStorage), () => null);
  return useMemo(() => (raw === null ? null : parseVouches(raw)), [raw]);
}

const HEX_PUBKEY = /^0[23][0-9a-f]{64}$/i;

export function VouchesView() {
  const wallet = useWallet();
  const appNetwork = useNetwork();
  const [picked, setPicked] = useState<BchNetwork | null>(null);
  const network = picked ?? appNetwork;
  const local = useLocalVouches();
  const [manual, setManual] = useState('');
  const connectedKey = wallet.state === 'connected' ? (wallet.stakerPubkeyHex ?? '') : '';
  const key = (connectedKey || manual.trim()).toLowerCase();
  const keyOk = HEX_PUBKEY.test(key);
  const [remote, setRemote] = useState<WallCard[] | null>(null);
  const [remoteErr, setRemoteErr] = useState<string | null>(null);

  useEffect(() => {
    if (!keyOk) return;
    let live = true;
    fetchVouchesFor(network, key)
      .then((cards) => {
        if (live) {
          setRemote(cards);
          setRemoteErr(null);
        }
      })
      .catch((e: Error) => {
        if (live) {
          setRemote(null);
          setRemoteErr(e.message);
        }
      });
    return () => {
      live = false;
    };
  }, [key, keyOk, network]);
  const listed = keyOk ? remote : null;
  const listedErr = keyOk ? remoteErr : null;

  const localMine = keyOk && local ? vouchesForKey(local, key) : local ?? [];
  const listedIds = new Set((listed ?? []).map((c) => c.pledgeId));
  const unlistedLocal = localMine.filter((v) => v.network === network && !listedIds.has(v.id));

  return (
    <>
      <header className="screen-head">
        <div>
          <p className="crumbs">
            <Link href="/">Vouch</Link> / My vouches
          </p>
          <h1>My vouches</h1>
          <p className="lede">
            Pledges where you are the verifier: listed ones for the connected key, plus any verify links this browser has opened.
          </p>
        </div>
        <Link className="btn btn-ghost" href="/pledges">
          My pledges
        </Link>
      </header>

      <div className="wall-toolbar">
        <div className="wall-tabs" role="tablist" aria-label="Network">
          {NETWORKS.map((n) => (
            <button key={n} type="button" role="tab" aria-selected={network === n} onClick={() => setPicked(n)}>
              {networkLabel(n)}
            </button>
          ))}
        </div>
      </div>

      <div className="panel" style={{ marginBottom: 18 }}>
        {wallet.state === 'connected' && connectedKey ? (
          <p className="hint" data-testid="vouches-key">
            Showing vouches for the connected wallet.
          </p>
        ) : (
          <>
            <p className="hint">Connect the verifier wallet, or paste its public key.</p>
            <div className="row-wrap" style={{ marginTop: 10 }}>
              <ConnectWallet />
              <div className="field" style={{ flex: 1, minWidth: 220 }}>
                <label htmlFor="voucher-key">Verifier key</label>
                <input id="voucher-key" spellCheck={false} value={manual} onChange={(e) => setManual(e.target.value)} placeholder="02… or 03…" data-testid="vouches-manual-key" />
              </div>
            </div>
          </>
        )}
      </div>

      {listedErr && (
        <p className="callout" role="alert">
          Listed vouches didn’t load: {listedErr}
        </p>
      )}

      {!keyOk && (!local || local.length === 0) ? (
        <div className="empty" data-testid="vouches-empty">
          <p>Connect a wallet or paste a verifier key to see listed vouches. Links you open at /verify are also saved in this browser.</p>
        </div>
      ) : (listed && listed.length === 0 && unlistedLocal.length === 0 && keyOk) || (!keyOk && localMine.filter((v) => v.network === network).length === 0) ? (
        <div className="empty" data-testid="vouches-empty">
          <p>No vouches on {networkLabel(network)} for this key yet.</p>
        </div>
      ) : (
        <div className="stack" data-testid="vouches-list">
          {(listed ?? []).map((c) => (
            <Link key={c.pledgeId} className="pledge-row" href={`/wall/${c.pledgeId}`}>
              <div>
                <h2>{c.habit}</h2>
                <p className="meta">
                  {formatBch(c.stakeSats)} · {c.state === 'active' ? (c.deadlineAt ? `Deadline ${formatDateTime(c.deadlineAt)}` : `Block ${c.deadline}`) : c.state === 'kept' ? 'Refunded' : 'Paid to the beneficiary'}
                </p>
              </div>
              <span className="badge">{c.state === 'active' ? 'Listed' : c.state === 'kept' ? 'Kept' : 'Paid'}</span>
              <span className={`network-badge${c.network === 'mainnet' ? ' is-mainnet' : ''}`}>{c.network === 'mainnet' ? 'Mainnet' : 'Chipnet'}</span>
            </Link>
          ))}
          {unlistedLocal.map((v) => (
            <div key={v.id} className="pledge-row" data-testid="vouch-unlisted">
              <div>
                <h2>{v.promise}</h2>
                <p className="meta">
                  {formatBch(v.stakeSats)} · Deadline {v.deadlineAt ? formatDateTime(v.deadlineAt) : `block ${v.deadline}`} · unlisted, saved from a verify link in this browser
                </p>
              </div>
              <span className="badge badge-off">Unlisted</span>
              <span className={`network-badge${v.network === 'mainnet' ? ' is-mainnet' : ''}`}>{v.network === 'mainnet' ? 'Mainnet' : 'Chipnet'}</span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
