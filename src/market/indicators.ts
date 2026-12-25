import type { Bar } from './prices.js';

/* Wallee's indicators.py, in TypeScript. Same definitions and the same rule:
 * the value at row t uses nothing after row t. Warm-up rows are NaN. */

export function ema(s: number[], n: number): number[] {
  const k = 2 / (n + 1); let e = NaN;
  return s.map((v, i) => { e = i === 0 ? v : e + k * (v - e); return i >= n - 1 ? e : NaN; });
}
/** Wilder smoothing, pandas ewm(alpha=1/n, adjust=False). */
function wilder(s: number[], n: number): number[] {
  let e = NaN; let seen = 0;
  return s.map((v) => {
    if (Number.isNaN(v)) return NaN;
    e = seen === 0 ? v : e + (v - e) / n; seen += 1;
    return seen >= n ? e : NaN;
  });
}
export function trueRange(b: Bar[]): number[] {
  return b.map((x, i) => {
    const p = i > 0 ? b[i - 1]!.close : x.close;
    return Math.max(x.high - x.low, Math.abs(x.high - p), Math.abs(x.low - p));
  });
}
export const atr = (b: Bar[], n = 14): number[] => wilder(trueRange(b), n);

export function adx(b: Bar[], n = 14): number[] {
  const plus: number[] = []; const minus: number[] = [];
  b.forEach((x, i) => {
    const up = i > 0 ? x.high - b[i - 1]!.high : 0;
    const down = i > 0 ? b[i - 1]!.low - x.low : 0;
    plus.push(up > down && up > 0 ? up : 0); minus.push(down > up && down > 0 ? down : 0);
  });
  const tr = wilder(trueRange(b), n); const p = wilder(plus, n); const m = wilder(minus, n);
  return wilder(tr.map((_, i) => {
    const sum = p[i]! + m[i]!;
    return Number.isNaN(sum) || sum === 0 ? NaN : (100 * Math.abs(p[i]! - m[i]!)) / sum;
  }), n);
}
export const roc = (s: number[], n: number): number[] => s.map((v, i) => (i >= n ? v / s[i - n]! - 1 : NaN));

/** Where today's close sits in the last n bars' range: 0 the low, 1 the high. */
export function rangePosition(b: Bar[], n: number): number[] {
  return b.map((x, i) => {
    if (i < n - 1) return NaN;
    let hi = -Infinity; let lo = Infinity;
    for (let k = i - n + 1; k <= i; k += 1) { hi = Math.max(hi, b[k]!.close); lo = Math.min(lo, b[k]!.close); }
    return hi === lo ? 0.5 : (x.close - lo) / (hi - lo);
  });
}
/** Root mean square of daily log returns over n bars. */
export function realisedVol(r: number[], n: number): number[] {
  return r.map((_, i) => {
    if (i < n) return NaN;
    let s = 0; for (let k = i - n + 1; k <= i; k += 1) s += r[k]! ** 2;
    return Math.sqrt(s / n);
  });
}
/** RiskMetrics volatility, decay 0.94: the standard to beat for a range. */
export function ewmaVol(r: number[], lambda = 0.94): number[] {
  let v = NaN;
  return r.map((x, i) => {
    if (i === 0) return NaN;
    v = i === 1 ? x * x : lambda * v + (1 - lambda) * x * x;
    return i >= 20 ? Math.sqrt(v) : NaN;
  });
}
