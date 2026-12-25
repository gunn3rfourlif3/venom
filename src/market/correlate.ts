import type { Bar } from './prices.js';
import type { ToneDay } from './features.js';
import { newsReadings } from './features.js';
import { rng } from './models.js';

/* Does the news move with the market, and which moves first?
 *
 * Trying 21 lags and keeping the best one finds a "relationship" in pure
 * noise most of the time. So the significance here is for the best of all 21
 * at once: the news series is slid round by a random amount, which keeps its
 * own rhythm and destroys any true link, and the best of 21 is taken again.
 * p is how often chance alone does as well as the real thing, already
 * multiplied up for the number of topics tried on the same market.
 */

export const MAX_LAG = 10;
export interface LagProfile {
  topic: string; n: number;
  /** lag -> rank correlation. Positive lag: news first. Negative: market first. */
  lags: number[]; rho: number[];
  best_lag: number; best_rho: number; p: number;
  /** Rank correlation needed anywhere in the profile to beat chance at 5%. */
  threshold: number;
}

export function ranks(v: number[]): number[] {
  const o = v.map((_, i) => i).sort((a, b) => v[a]! - v[b]!); const r = Array<number>(v.length);
  for (let i = 0; i < o.length;) {
    let j = i; while (j + 1 < o.length && v[o[j + 1]!] === v[o[i]!]) j += 1;
    for (let k = i; k <= j; k += 1) r[o[k]!] = (i + j) / 2;
    i = j + 1;
  }
  const m = (v.length - 1) / 2; let s = 0; for (const x of r) s += (x - m) ** 2; s = Math.sqrt(s) || 1;
  return r.map((x) => (x - m) / s);          // unit length, so a dot product is the correlation
}

/** News aligned to trading days: a trading day owns every calendar day since
 *  the previous one, so weekend news lands on Monday rather than vanishing. */
export function alignNews(days: string[], rows: ToneDay[]): number[] {
  const raw = new Map(rows.map((r) => [r.day, r.tone]));
  const daily = days.map((d, i) => {
    let s = 0; let c = 0; const from = i > 0 ? Date.parse(days[i - 1]!) : Date.parse(d) - 86_400_000;
    for (let t = from + 86_400_000; t <= Date.parse(d); t += 86_400_000) {
      const v = raw.get(new Date(t).toISOString().slice(0, 10)); if (v !== undefined) { s += v; c += 1; }
    }
    return c > 0 ? s / c : NaN;
  });
  // Surprise: today's tone against its own previous 20 trading days.
  return daily.map((v, i) => {
    let s = 0; let c = 0; for (let k = Math.max(0, i - 20); k < i; k += 1) if (!Number.isNaN(daily[k]!)) { s += daily[k]!; c += 1; }
    return c >= 10 ? v - s / c : NaN;
  });
}

export function lagProfile(bars: Bar[], rows: ToneDay[], topic: string, tried = 1, draws = 1000): LagProfile | null {
  const days = bars.map((b) => b.day); const news = alignNews(days, rows);
  const ret = bars.map((b, i) => (i > 0 ? Math.log(b.close / bars[i - 1]!.close) : NaN));
  const keep = days.map((_, i) => i).filter((i) => !Number.isNaN(news[i]!) && !Number.isNaN(ret[i]!));
  const n = keep.length; if (n < 120) return null;
  const a = ranks(keep.map((i) => news[i]!)); const b = ranks(keep.map((i) => ret[i]!));
  const lags = Array.from({ length: 2 * MAX_LAG + 1 }, (_, k) => k - MAX_LAG);
  const profile = (shift: number): number[] => lags.map((lag) => {
    let s = 0;                                 // news at i-lag against the return at i
    for (let i = Math.max(0, lag); i < n + Math.min(0, lag); i += 1) s += a[(i - lag + shift) % n]! * b[i]!;
    return s;
  });
  const rho = profile(0); let k = 0; rho.forEach((v, i) => { if (Math.abs(v) > Math.abs(rho[k]!)) k = i; });
  const rand = rng(11); const max: number[] = [];
  for (let d = 0; d < draws; d += 1) max.push(Math.max(...profile(30 + Math.floor(rand() * (n - 60))).map(Math.abs)));
  max.sort((x, y) => x - y);
  return { topic, n, lags, rho: rho.map((v) => Number(v.toFixed(4))), best_lag: lags[k]!, best_rho: Number(rho[k]!.toFixed(4)),
    p: Math.min(1, (tried * (1 + max.filter((m) => m >= Math.abs(rho[k]!)).length)) / (draws + 1)), threshold: Number(max[Math.floor(draws * (1 - 0.05 / tried))]!.toFixed(4)) };
}

/** Rolling same-day correlation, to show whether the link comes and goes. */
export function rollingCorrelation(bars: Bar[], rows: ToneDay[], window = 120): Array<{ day: string; rho: number }> {
  const days = bars.map((b) => b.day); const news = alignNews(days, rows); const out: Array<{ day: string; rho: number }> = [];
  const ret = bars.map((b, i) => (i > 0 ? Math.log(b.close / bars[i - 1]!.close) : NaN));
  for (let i = window; i < days.length; i += 5) {
    const a: number[] = []; const b: number[] = [];
    for (let k = i - window + 1; k <= i; k += 1) if (!Number.isNaN(news[k]!) && !Number.isNaN(ret[k]!)) { a.push(news[k]!); b.push(ret[k]!); }
    if (a.length < window * 0.8) continue;
    const ra = ranks(a); const rb = ranks(b); out.push({ day: days[i]!, rho: Number(ra.reduce((s, v, j) => s + v * rb[j]!, 0).toFixed(3)) });
  }
  return out;
}

/** The chart's mood line: tone averaged over a week, against its own 90 days. */
export function moodSeries(rows: ToneDay[]): Map<string, number> {
  const r = newsReadings(rows); const out = new Map<string, number>();
  r.days.forEach((d, i) => { const w = r.shock.slice(Math.max(0, i - 4), i + 1).filter((v) => !Number.isNaN(v));
    if (w.length >= 3) out.set(d, Number((w.reduce((s, v) => s + v, 0) / w.length).toFixed(3))); });
  return out;
}
