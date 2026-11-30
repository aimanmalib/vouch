// Rebuild a TVL / count series from listed pledges' lock and end times. No interpolation
// and no invented points: a pledge without a usable start time is left out of the graph
// (it can still appear on the wall and in the current figures).
import type { WallState } from './wall';

export interface SeriesSource {
  stakeSats: string;
  state: WallState;
  /** ms, when the stake was first locked (funding tx). */
  lockedAt?: number;
  /** ms, listing time; used only when lockedAt is missing. */
  listedAt?: number;
  /** ms, when the spend that ended it landed. */
  endedAt?: number;
}

export interface SeriesPoint {
  t: number;
  tvlSats: string;
  activeCount: number;
  vouchesMade: number;
}

function startOf(c: SeriesSource): number | null {
  const t = c.lockedAt ?? c.listedAt;
  return t && t > 0 ? t : null;
}

/**
 * Step through every lock and end, in time order, and emit a point at each event,
 * plus one at `now` so the current TVL is visible. Stakes that end without a start
 * are ignored. An end before its start is ignored.
 */
export function seriesFromCards(cards: SeriesSource[], now: number): SeriesPoint[] {
  type Ev = { t: number; kind: 'lock' | 'end'; sats: bigint };
  const evs: Ev[] = [];
  for (const c of cards) {
    const start = startOf(c);
    if (!start) continue;
    let sats = 0n;
    try {
      sats = BigInt(c.stakeSats);
    } catch {
      continue;
    }
    if (sats <= 0n) continue;
    evs.push({ t: start, kind: 'lock', sats });
    if (c.state !== 'active' && c.endedAt && c.endedAt >= start) evs.push({ t: c.endedAt, kind: 'end', sats });
  }
  evs.sort((a, b) => a.t - b.t || (a.kind === 'lock' ? -1 : 1));
  const points: SeriesPoint[] = [];
  let tvl = 0n;
  let active = 0;
  let made = 0;
  const push = (t: number) => {
    const last = points[points.length - 1];
    if (last && last.t === t) {
      last.tvlSats = tvl.toString();
      last.activeCount = active;
      last.vouchesMade = made;
      return;
    }
    points.push({ t, tvlSats: tvl.toString(), activeCount: active, vouchesMade: made });
  };
  for (const e of evs) {
    if (e.kind === 'lock') {
      tvl += e.sats;
      active += 1;
      made += 1;
    } else {
      tvl -= e.sats;
      if (tvl < 0n) tvl = 0n;
      active = Math.max(0, active - 1);
    }
    push(e.t);
  }
  if (now && (!points.length || points[points.length - 1].t < now)) {
    if (points.length) push(now);
  }
  return points;
}
