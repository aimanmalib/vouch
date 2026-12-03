// TursoWallStore's SQL against a real SQLite (node:sqlite) behind a fake Turso HTTP pipeline: the additive schema
// changes run once per instance and apply to the table as production has it, and the identity flag round-trips.
// Skipped on Node versions without node:sqlite (before 22.5).
import { describe, it, expect } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { TursoWallStore, type ListingRow } from '@/server/wallStore';

const sqlite = await import('node:sqlite').catch(() => null);

type Arg = { type: string; value?: string | number };

/** Answers Turso's /v2/pipeline the way libSQL does, running each statement on `db`. Counts executed statements. */
function fakeTurso(db: DatabaseSync, opts: { failNext?: number } = {}) {
  const seen: string[] = [];
  let fail = opts.failNext ?? 0;
  const cell = (v: unknown) =>
    v === null ? { type: 'null' } : typeof v === 'number' || typeof v === 'bigint' ? { type: 'integer', value: String(v) } : { type: 'text', value: String(v) };
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    if (fail > 0) {
      fail--;
      throw new Error('network down');
    }
    const body = JSON.parse(String(init.body)) as { requests: Array<{ type: string; stmt?: { sql: string; args: Arg[] } }> };
    const results = body.requests.map((r) => {
      if (r.type !== 'execute' || !r.stmt) return { type: 'ok', response: { type: 'close' } };
      seen.push(r.stmt.sql);
      const args = r.stmt.args.map((a) => (a.type === 'null' ? null : a.type === 'integer' || a.type === 'float' ? Number(a.value) : (a.value as string)));
      try {
        const st = db.prepare(r.stmt.sql);
        if (/^\s*select/i.test(r.stmt.sql)) {
          const rows = st.all(...args) as Array<Record<string, unknown>>;
          const cols = rows.length ? Object.keys(rows[0]) : [];
          return { type: 'ok', response: { type: 'execute', result: { cols: cols.map((name) => ({ name })), rows: rows.map((row) => cols.map((c) => cell(row[c]))), affected_row_count: 0 } } };
        }
        const info = st.run(...args);
        return { type: 'ok', response: { type: 'execute', result: { cols: [], rows: [], affected_row_count: Number(info.changes) } } };
      } catch (e) {
        return { type: 'error', error: { message: (e as Error).message } };
      }
    });
    return new Response(JSON.stringify({ results }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetchImpl, seen };
}

/** The listings table as it was before any additive column, plus the attempts table. */
function baseDb(withDisplayColumns = false) {
  const db = new sqlite!.DatabaseSync(':memory:');
  db.exec(`CREATE TABLE listings (pledge_id TEXT PRIMARY KEY, contract_address TEXT UNIQUE, network TEXT, version INTEGER, habit TEXT,
    staker_pubkey TEXT, terms_json TEXT, created_at INTEGER, legacy INTEGER, hidden INTEGER DEFAULT 0, state TEXT, state_json TEXT,
    checked_at INTEGER, list_secret_hash TEXT${withDisplayColumns ? ', verifier_name TEXT, proof TEXT, locked_at INTEGER' : ''})`);
  db.exec('CREATE TABLE list_attempts (id INTEGER PRIMARY KEY, ip_hash TEXT, staker_pubkey TEXT, at INTEGER)');
  return db;
}

const columns = (db: DatabaseSync) => (db.prepare('PRAGMA table_info(listings)').all() as Array<{ name: string }>).map((c) => c.name);

const ROW: ListingRow = {
  pledgeId: 'ab'.repeat(16),
  contractAddress: 'bchtest:pcontract',
  network: 'chipnet',
  version: 1,
  habit: 'Run 5k',
  stakerPubkey: '02' + '11'.repeat(32),
  termsJson: JSON.stringify({ verifierPubkey: '03' + '22'.repeat(32) }),
  createdAt: 1,
  legacy: false,
  hidden: false,
  state: 'active',
  stateJson: '{}',
  checkedAt: 1,
  listSecretHash: 'cd'.repeat(32),
  verifierName: null,
  proof: null,
};

describe.skipIf(!sqlite)('TursoWallStore on SQLite', () => {
  it('adds the additive columns once per instance, on a fresh table and on one that already has the older ones', async () => {
    for (const old of [false, true]) {
      const db = baseDb(old);
      const t = fakeTurso(db);
      const store = new TursoWallStore('libsql://x.turso.io', 'token', t.fetchImpl);
      await store.ensureSchema();
      await store.ensureSchema();
      expect(columns(db)).toEqual(expect.arrayContaining(['verifier_name', 'proof', 'locked_at', 'show_identity']));
      expect(t.seen.filter((s) => s.startsWith('ALTER'))).toHaveLength(4);
    }
  });

  it('retries the schema change after a failed attempt', async () => {
    const db = baseDb(true);
    const t = fakeTurso(db, { failNext: 1 });
    const store = new TursoWallStore('libsql://x.turso.io', 'token', t.fetchImpl);
    await expect(store.ensureSchema()).rejects.toThrow(/network down/);
    await store.ensureSchema();
    expect(columns(db)).toContain('show_identity');
  });

  it('stores and reads the identity flag with the other display fields; older rows read as off', async () => {
    const db = baseDb(true);
    const store = new TursoWallStore('libsql://x.turso.io', 'token', fakeTurso(db).fetchImpl);
    await store.ensureSchema();
    await store.insert(ROW);
    // A row written before the column existed has NULL there.
    db.prepare('UPDATE listings SET show_identity = NULL').run();
    expect((await store.get(ROW.pledgeId))?.showIdentity).toBe(false);
    await store.updateDisplay(ROW.pledgeId, { verifierName: 'Miguel (StrungSafe)', proof: 'https://example.com/x', showIdentity: true });
    expect(await store.get(ROW.pledgeId)).toMatchObject({ verifierName: 'Miguel (StrungSafe)', proof: 'https://example.com/x', showIdentity: true });
    expect((await store.list('chipnet'))[0].showIdentity).toBe(true);
    expect((await store.listByVerifier('chipnet', '03' + '22'.repeat(32)))[0].showIdentity).toBe(true);
    await store.updateDisplay(ROW.pledgeId, { verifierName: null, proof: null, showIdentity: false });
    expect(await store.get(ROW.pledgeId)).toMatchObject({ verifierName: null, proof: null, showIdentity: false });
    await expect(store.updateDisplay('ef'.repeat(16), { verifierName: null, proof: null, showIdentity: true })).rejects.toThrow(/not found/);
  });

  it('lists the visible listings on a network with identity badges on, newest first, up to the limit', async () => {
    const db = baseDb(true);
    const store = new TursoWallStore('libsql://x.turso.io', 'token', fakeTurso(db).fetchImpl);
    await store.ensureSchema();
    const row = (n: number, extra: Partial<ListingRow> = {}): ListingRow => ({ ...ROW, pledgeId: n.toString(16).padStart(32, '0'), contractAddress: `bchtest:p${n}`, createdAt: n, showIdentity: true, ...extra });
    for (const r of [row(1), row(2, { showIdentity: false }), row(3), row(4, { hidden: true }), row(5, { network: 'mainnet' }), row(6), row(7)]) await store.insert(r);
    // A row written before the column existed has NULL there: off.
    db.prepare('UPDATE listings SET show_identity = NULL WHERE created_at = 7').run();
    expect((await store.listWithIdentity('chipnet', 10)).map((r) => r.createdAt)).toEqual([6, 3, 1]);
    expect((await store.listWithIdentity('chipnet', 2)).map((r) => r.createdAt)).toEqual([6, 3]);
    expect((await store.listWithIdentity('mainnet', 10)).map((r) => r.createdAt)).toEqual([5]);
  });
});
