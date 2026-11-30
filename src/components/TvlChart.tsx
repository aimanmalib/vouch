'use client';
import { formatBch, formatDateTime } from '@/lib/format';
import type { SeriesPoint } from '@/lib/tvlSeries';

/** SVG area + lines for listed-pledge TVL and count. Uses only the points given (real events). */
export function TvlChart({ series, title }: { series: SeriesPoint[]; title?: string }) {
  if (series.length < 2) {
    return (
      <p className="footnote" data-testid="tvl-chart-empty">
        A graph will show here once listed pledges have a lock time and at least two points to plot. Figures above are the current totals.
      </p>
    );
  }
  const w = 640;
  const h = 180;
  const pad = { l: 8, r: 8, t: 12, b: 24 };
  const innerW = w - pad.l - pad.r;
  const innerH = h - pad.t - pad.b;
  const t0 = series[0].t;
  const t1 = series[series.length - 1].t;
  const span = Math.max(1, t1 - t0);
  const tvlMax = series.reduce((m, p) => (BigInt(p.tvlSats) > m ? BigInt(p.tvlSats) : m), 0n);
  const countMax = series.reduce((m, p) => Math.max(m, p.vouchesMade, p.activeCount), 1);
  const x = (t: number) => pad.l + ((t - t0) / span) * innerW;
  const yTvl = (s: string) => {
    const v = tvlMax === 0n ? 0 : Number((BigInt(s) * 1000n) / tvlMax) / 1000;
    return pad.t + innerH - v * innerH;
  };
  const yCount = (n: number) => pad.t + innerH - (n / countMax) * innerH;
  const tvlPath = series.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(p.t).toFixed(1)},${yTvl(p.tvlSats).toFixed(1)}`).join(' ');
  const area = `${tvlPath} L${x(t1).toFixed(1)},${(pad.t + innerH).toFixed(1)} L${x(t0).toFixed(1)},${(pad.t + innerH).toFixed(1)} Z`;
  const madePath = series.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(p.t).toFixed(1)},${yCount(p.vouchesMade).toFixed(1)}`).join(' ');
  const last = series[series.length - 1];
  return (
    <figure className="tvl-chart" data-testid="tvl-chart">
      <figcaption>
        {title ?? 'Listed vouches over time'}
        <span className="footnote" style={{ display: 'block' }}>
          From on-chain lock and end times (listing time if the lock time isn’t known). Last point: {formatBch(last.tvlSats)} locked, {last.activeCount} active, {last.vouchesMade} made. {formatDateTime(t0)} to {formatDateTime(t1)}.
        </span>
      </figcaption>
      <svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label="TVL and vouch count over time">
        <path d={area} className="tvl-area" />
        <path d={tvlPath} className="tvl-line" fill="none" />
        <path d={madePath} className="count-line" fill="none" />
      </svg>
      <ul className="tvl-legend">
        <li>
          <span className="swatch swatch-tvl" /> TVL (active stake)
        </li>
        <li>
          <span className="swatch swatch-count" /> Vouches made (cumulative)
        </li>
      </ul>
    </figure>
  );
}
