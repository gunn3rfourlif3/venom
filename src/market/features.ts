import type { Bar } from './prices.js';
import { adx, atr, ema, ewmaVol, rangePosition, realisedVol, roc } from './indicators.js';

/* What the model is allowed to know, and when.
 *
 * THE CLOCK IS THE WHOLE JOB. A forecast is made after the close of trading
 * day t and is about closes after it. So a row for day t holds:
 *   - this instrument's own prices up to and including t
 *   - every other market only BEFORE t. New York closes after Johannesburg,
 *     so "the same day's" S&P is tomorrow's news and quietly makes any JSE
 *     model look clever.
 *   - news only up to the day before t. GDELT publishes a day's file the
 *     following morning.
 * market.test.ts breaks if any of the three slips.
 */

export interface ToneDay { day: string; tone: number; articles: number }
export interface FeatureSet {
  days: string[]; close: number[]; names: string[];
  /** row -> feature. NaN where there is not enough history. */
  X: number[][];
  /** True for features that come from news. */
  isNews: boolean[];
  /** RiskMetrics daily volatility, the baseline the range is judged against. */
  baseVol: number[];
  logRet: number[];
}

/** Index of the last entry strictly before `day`, or -1. */
function before(days: string[], day: string): number {
  let lo = 0; let hi = days.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (days[m]! < day) lo = m + 1; else hi = m; }
  return lo - 1;
}

const DAY = 86_400_000;
const LONG = 90;

/** Trailing news readings, one per calendar day. Tone is measured against its
 *  own previous 90 days because its level drifts with which papers GDELT is
 *  reading that year, and that drift is not a mood. */
export function newsReadings(rows: ToneDay[]): { days: string[]; shock: number[]; change: number[]; volume: number[] } {
  if (rows.length === 0) return { days: [], shock: [], change: [], volume: [] };
  const map = new Map(rows.map((r) => [r.day, r]));
  const first = Date.parse(rows[0]!.day); const last = Date.parse(rows[rows.length - 1]!.day);
  const days: string[] = []; const tone: number[] = []; const vol: number[] = [];
  for (let t = first; t <= last; t += DAY) {
    const d = new Date(t).toISOString().slice(0, 10); const r = map.get(d);
    days.push(d); tone.push(r ? r.tone : NaN); vol.push(r ? Math.log1p(r.articles) : NaN);
  }
  const mean = (s: number[], i: number, n: number): number => {
    let sum = 0; let c = 0;
    for (let k = Math.max(0, i - n + 1); k <= i; k += 1) if (!Number.isNaN(s[k]!)) { sum += s[k]!; c += 1; }
    return c >= n * 0.5 ? sum / c : NaN;
  };
  const sd = (s: number[], i: number, n: number, m: number): number => {
    let sum = 0; let c = 0;
    for (let k = Math.max(0, i - n + 1); k <= i; k += 1) if (!Number.isNaN(s[k]!)) { sum += (s[k]! - m) ** 2; c += 1; }
    return c >= n * 0.5 ? Math.sqrt(sum / c) : NaN;
  };
  const out = { days, shock: [] as number[], change: [] as number[], volume: [] as number[] };
  for (let i = 0; i < days.length; i += 1) {
    const m = mean(tone, i, LONG); const s = sd(tone, i, LONG, m) || NaN;
    out.shock.push((mean(tone, i, 3) - m) / s);
    out.change.push((mean(tone, i, 7) - (i >= 7 ? mean(tone, i - 7, 7) : NaN)) / s);
    const vm = mean(vol, i, LONG);
    out.volume.push((mean(vol, i, 3) - vm) / (sd(vol, i, LONG, vm) || NaN));
  }
  return out;
}

export function buildFeatures(
  bars: Bar[], drivers: Record<string, Bar[]>, news: Record<string, ToneDay[]>,
): FeatureSet {
  const days = bars.map((b) => b.day); const close = bars.map((b) => b.close);
  const logRet = close.map((c, i) => (i > 0 ? Math.log(c / close[i - 1]!) : NaN));
  const v5 = realisedVol(logRet, 5); const v20 = realisedVol(logRet, 20); const v60 = realisedVol(logRet, 60);
  const base = ewmaVol(logRet);
  const e20 = ema(close, 20); const e50 = ema(close, 50); const e200 = ema(close, 200);
  const a14 = atr(bars, 14); const cols: Array<{ name: string; v: number[]; news: boolean }> = [];
  const add = (name: string, v: number[], isNews = false): void => { cols.push({ name, v, news: isNews }); };

  for (const n of [1, 5, 20, 60]) add(`ret_${n}`, roc(close, n).map((x, i) => x / (v60[i]! * Math.sqrt(n))));
  add('trend_200', close.map((c, i) => c / e200[i]! - 1));
  add('ema_cross', e20.map((x, i) => x / e50[i]! - 1));
  add('adx', adx(bars, 14)); add('atr_pct', a14.map((x, i) => x / close[i]!));
  add('range_20', rangePosition(bars, 20)); add('range_55', rangePosition(bars, 55));
  add('vol_5', v5.map((x) => Math.log(x + 1e-5))); add('vol_20', v20.map((x) => Math.log(x + 1e-5)));
  add('vol_60', v60.map((x) => Math.log(x + 1e-5))); add('vol_ewma', base.map((x) => Math.log(x + 1e-5)));

  for (const [sym, d] of Object.entries(drivers)) {
    const dd = d.map((b) => b.day); const dc = d.map((b) => b.close);
    const at = days.map((day) => before(dd, day));
    const lag = (s: number[]): number[] => at.map((i) => (i >= 0 ? s[i]! : NaN));
    if (sym === 'VIX') { add('VIX_level', lag(dc.map(Math.log))); add('VIX_chg5', lag(roc(dc, 5))); continue; }
    add(`${sym}_ret1`, lag(roc(dc, 1))); add(`${sym}_ret5`, lag(roc(dc, 5)));
  }
  for (const [topic, rows] of Object.entries(news)) {
    const r = newsReadings(rows); const at = days.map((day) => before(r.days, day));
    // A reading more than four days old is not today's news.
    const lag = (s: number[]): number[] => at.map((i, k) => (
      i >= 0 && Date.parse(days[k]!) - Date.parse(r.days[i]!) <= 4 * DAY ? s[i]! : NaN));
    add(`news_${topic}_shock`, lag(r.shock), true); add(`news_${topic}_change`, lag(r.change), true);
    if (topic !== 'world') add(`news_${topic}_volume`, lag(r.volume), true);
  }
  return { days, close, logRet, baseVol: base, names: cols.map((c) => c.name), isNews: cols.map((c) => c.news),
    X: days.map((_, i) => cols.map((c) => (Number.isFinite(c.v[i]!) ? c.v[i]! : NaN))) };
}
