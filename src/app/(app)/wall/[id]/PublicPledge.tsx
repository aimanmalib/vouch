'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import type { WallCard } from '@/lib/wall';
import { fetchListedPledge } from '@/lib/wallActions';
import { usePledges } from '@/lib/usePledges';
import { PledgeStatus } from '@/app/(app)/pledges/PledgeStatus';
import { RenderBoundary } from '@/components/RenderBoundary';
import { formatBch, formatDateTime } from '@/lib/format';
import { explorerAddr, networkLabel } from '@/lib/network';
import { TxLink } from '@/components/TxLink';
import { IdentityBadge, IdentityNote, useIdentities } from '@/components/IdentityBadge';

const TAG = { active: 'In progress', kept: 'Refunded', paid: 'Paid to the beneficiary' } as const;

function isHttps(s: string) {
  return s.toLowerCase().startsWith('https://');
}

export function PublicPledge({ id }: { id: string }) {
  const pledges = usePledges();
  const mine = pledges?.find((p) => p.id.toLowerCase() === id.toLowerCase());
  const [card, setCard] = useState<WallCard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  // Identity badges, when the staker turned them on (the owner sees their own controls instead).
  const identity = mine ? undefined : card?.identity;
  const ids = useIdentities(identity ? [identity.staker, ...identity.verifiers] : []);

  useEffect(() => {
    let live = true;
    fetchListedPledge(id)
      .then((res) => {
        if (!live) return;
        if (res.ok) {
          setCard(res.card);
          setError(null);
          setMissing(false);
        } else {
          setCard(null);
          setMissing(!!res.missing);
          setError(res.error);
        }
      })
      .catch((e: Error) => {
        if (live) {
          setCard(null);
          setError(e.message);
        }
      });
    return () => {
      live = false;
    };
  }, [id]);

  if (pledges === null && !card && !error) return <p className="hint">Loading…</p>;

  // Owner: show the same controls as /pledges/<id>, plus a note that this URL is the public page.
  if (mine) {
    return (
      <RenderBoundary
        key={mine.id}
        label="Pledge status"
        fallback={
          <div className="empty" style={{ marginTop: 32 }}>
            <h1 style={{ marginTop: 0 }}>{mine.promise}</h1>
            <p>
              This pledge couldn’t be shown. Your coins are safe in its contract on Bitcoin Cash.{' '}
              <Link href={`/pledges/${mine.id}`}>Open it from My pledges</Link>.
            </p>
          </div>
        }
      >
        {mine.listedAt || card ? (
          <p className="callout" role="note" data-testid="owner-public-note">
            This is your pledge. Other people see a read-only page at this URL, without the buttons to end it or ask your verifier to sign.{' '}
            <Link href={`/pledges/${mine.id}`}>Open the owner page</Link>.
          </p>
        ) : null}
        <PledgeStatus pledge={mine} />
      </RenderBoundary>
    );
  }

  if (!card && !error) return <p className="hint">Loading…</p>;
  if (!card) {
    return (
      <div className="empty" style={{ marginTop: 32 }} data-testid="public-pledge-missing">
        <h1 style={{ marginTop: 0 }}>{missing ? 'Pledge not found' : 'This page didn’t load'}</h1>
        <p>
          {missing
            ? 'No listed pledge has this id. Unlisted pledges are only in the browser that created them.'
            : error}
        </p>
        <p>
          <Link href="/wall">Back to the wall</Link>
        </p>
      </div>
    );
  }

  const verifier =
    card.verifierType === 'demo' ? 'Vouch demo' : card.verifierName ? card.verifierName : card.version === 2 ? `${card.threshold} of ${card.verifierCount} verifiers` : 'A friend';
  const named = !!card.verifierName && card.verifierType !== 'demo';

  return (
    <article className="public-pledge" data-testid="public-pledge">
      <header className="screen-head">
        <div>
          <p className="crumbs">
            <Link href="/">Vouch</Link> / <Link href="/wall">Wall</Link> / Pledge
          </p>
          <p className="example-tag">{TAG[card.state]}</p>
          <h1>{card.habit}</h1>
          <p className="lede">
            A listed vouch on {networkLabel(card.network)}. Read-only: you can see how it stands, not end it or sign it.
          </p>
        </div>
      </header>

      <div className="panel">
        <dl className="kv">
          <div className="kv-row">
            <dt>Staker</dt>
            <dd>
              <span className="addr">{card.stakerShort}</span>
              {identity && <IdentityBadge address={identity.staker} identity={ids?.get(identity.staker)} />}
            </dd>
          </div>
          <div className="kv-row">
            <dt>Stake</dt>
            <dd>{formatBch(card.stakeSats)}</dd>
          </div>
          <div className="kv-row">
            <dt>Verifier</dt>
            <dd>
              {verifier}
              {named && (
                <span className="footnote" style={{ display: 'block' }} data-testid="name-source">
                  Name given by the staker, not a verified identity.
                </span>
              )}
              {identity?.verifiers.map((a, i) => (
                <IdentityBadge key={a} address={a} identity={ids?.get(a)} label={identity.verifiers.length > 1 ? `Verifier ${i + 1}` : undefined} />
              ))}
            </dd>
          </div>
          <div className="kv-row">
            <dt>{card.state === 'active' ? 'Deadline' : 'Ended'}</dt>
            <dd>
              {card.state === 'active'
                ? card.deadlineAt
                  ? formatDateTime(card.deadlineAt)
                  : `Block ${card.deadline}`
                : card.endedAt
                  ? formatDateTime(card.endedAt)
                  : '—'}
            </dd>
          </div>
          {card.state === 'paid' && (
            <div className="kv-row">
              <dt>Outcome</dt>
              <dd>{card.paidHow === 'forfeited' ? 'Forfeited after the deadline' : card.paidHow === 'broken' ? 'Ruled broken' : 'Paid out'}</dd>
            </div>
          )}
          {card.proof && (
            <div className="kv-row">
              <dt>Proof</dt>
              <dd data-testid="public-proof">
                {isHttps(card.proof) ? (
                  <a href={card.proof} target="_blank" rel="noreferrer">
                    {card.proof}
                  </a>
                ) : (
                  card.proof
                )}
                <span className="footnote" style={{ display: 'block' }}>
                  Off-chain: the verifier checks this; it is not enforced by the contract.
                </span>
              </dd>
            </div>
          )}
          <div className="kv-row">
            <dt>Contract</dt>
            <dd className="addr">
              <a href={explorerAddr(card.network, card.contractAddress)} target="_blank" rel="noreferrer">
                {card.contractAddress}
              </a>
            </dd>
          </div>
          <div className="kv-row">
            <dt>Network</dt>
            <dd>{networkLabel(card.network)}</dd>
          </div>
        </dl>
        {identity && <IdentityNote />}
        {card.endTxid && <TxLink txid={card.endTxid} network={card.network} label="End tx" />}
        {!card.endTxid && (
          <p className="footnote" style={{ marginTop: 12 }}>
            On-chain details:{' '}
            <a href={explorerAddr(card.network, card.contractAddress)} target="_blank" rel="noreferrer">
              block explorer
            </a>
            {card.legacy ? ' · this card is a documented test run.' : ''}
          </p>
        )}
      </div>
    </article>
  );
}
