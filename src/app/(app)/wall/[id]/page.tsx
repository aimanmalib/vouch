import { Suspense } from 'react';
import { PublicPledge } from './PublicPledge';

async function Inner({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <PublicPledge id={id} />;
}

/** /wall/<pledgeId>: public, read-only page for a listed pledge. Owners still see controls. */
export default function PublicPledgePage({ params }: { params: Promise<{ id: string }> }) {
  return (
    <main className="wrap page">
      <Suspense fallback={<p className="hint">Loading…</p>}>
        <Inner params={params} />
      </Suspense>
    </main>
  );
}
