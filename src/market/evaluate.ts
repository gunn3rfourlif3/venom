import type { FeatureSet } from './features.js';
import { contributions, fitBoosted, fitLogistic, fitRidge, predictBoosted, predictLinear, rng } from './models.js';
import type { Linear } from './models.js';

/* Forecast, score honestly, and publish only what earned it.
 *
 * This is Wallee's self-improvement gate applied to forecasts. Wallee keeps a
 * new setting only if it beats the current one by a clear margin, holds up in
 * each part of the history, and is no worse on recent data the search never
 * saw. Here the "current setting" is the dull answer:
 *   direction - the market's own long-run share of up days
 *   range     - RiskMetrics volatility, what a bank would use by default
 * A model that cannot beat the dull answer is not shown as a forecast.
 */

export const HORIZONS = [1, 5, 20] as const;
export type Horizon = (typeof HORIZONS)[number];
export const MIN_TRAIN = 750;       // three years before the first forecast
export const REFIT = 63;            // refit once a quarter, as time moves on
export const HOLDOUT = 250;         // the last year, kept out of every choice
const CAL = 500;                    // past forecasts the range is calibrated on
const MODELS = ['price_linear', 'news_linear', 'price_trees', 'news_trees', 'blend'] as const;
export type ModelName = (typeof MODELS)[number];

export const MODEL_LABEL: Record<string, string> = {
  price_linear: 'Prices, linear', news_linear: 'Prices and news, linear',
  price_trees: 'Prices, boosted trees', news_trees: 'Prices and news, boosted trees',
  blend: 'All four averaged', base: 'Baseline',
};

export interface Targets { ret: number[]; up: number[]; logRv: number[] }
export function targets(fs: FeatureSet, h: number): Targets {
  const n = fs.days.length; const ret = Array<number>(n).fill(NaN); const up = ret.slice(); const logRv = ret.slice();
  for (let i = 0; i + h < n; i += 1) {
    ret[i] = Math.log(fs.close[i + h]! / fs.close[i]!); up[i] = ret[i]! > 0 ? 1 : 0;
    let s = 0; for (let k = i + 1; k <= i + h; k += 1) s += fs.logRet[k]! ** 2;
    logRv[i] = Math.log(Math.sqrt(s / h) + 1e-3);
  }
  return { ret, up, logRv };
}

export interface Fitted { dir: (row: number[]) => Record<ModelName, number>; vol: (row: number[]) => Record<ModelName, number>; upRate: number; linear: Linear; linearCols: number[] }
/** Fit everything on the given rows. */
export function fitAll(fs: FeatureSet, t: Targets, rows: number[]): Fitted {
  const priceCols = fs.names.map((_, j) => j).filter((j) => !fs.isNews[j]);
  const allCols = fs.names.map((_, j) => j);
  const pick = (r: number[], c: number[]): number[] => c.map((j) => r[j]!);
  const Xp = rows.map((i) => pick(fs.X[i]!, priceCols)); const Xa = rows.map((i) => pick(fs.X[i]!, allCols));
  const up = rows.map((i) => t.up[i]!); const rv = rows.map((i) => t.logRv[i]!);
  const dl = [fitLogistic(Xp, up, 400), fitLogistic(Xa, up, 400)] as const;
  const db = [fitBoosted(Xp, up, true), fitBoosted(Xa, up, true)] as const;
  const vl = [fitRidge(Xp, rv, 30), fitRidge(Xa, rv, 30)] as const;
  const vb = [fitBoosted(Xp, rv, false), fitBoosted(Xa, rv, false)] as const;
  const run = (l: readonly [Linear, Linear], b: typeof db) => (row: number[]): Record<ModelName, number> => {
    const p = pick(row, priceCols); const a = pick(row, allCols);
    const o = { price_linear: predictLinear(l[0], p), news_linear: predictLinear(l[1], a),
      price_trees: predictBoosted(b[0], p), news_trees: predictBoosted(b[1], a), blend: 0 };
    o.blend = (o.price_linear + o.news_linear + o.price_trees + o.news_trees) / 4; return o;
  };
  return { dir: run(dl, db), vol: run(vl, vb), upRate: up.reduce((s, v) => s + v, 0) / up.length, linear: dl[1], linearCols: allCols };
}

export interface Scored {
  idx: number[]; ret: number[]; up: number[];
  p: Record<string, number[]>;                       // model -> P(up)
  sigma: Record<string, number[]>;                   // model -> volatility of the h-day move
  lo: Record<string, number[]>; hi: Record<string, number[]>;   // 80% range, log return
  miss: Record<string, number>;                      // the adapted miss rate, as of today
}

const usable = (fs: FeatureSet, i: number): boolean => !Number.isNaN(fs.baseVol[i]!) && !Number.isNaN(fs.X[i]![fs.names.indexOf('trend_200')]!);
const quantile = (v: number[], q: number): number => {
  const s = v.slice().sort((a, b) => a - b); const k = q * (s.length - 1); const f = Math.floor(k);
  return s[f]! + (k - f) * ((s[f + 1] ?? s[f]!) - s[f]!);
};

/** Turn volatility into a range that should hold `1 - miss` of the time, from
 *  forecasts whose outcome was already known. This is conformal calibration:
 *  whatever the volatility model gets wrong on average, the record corrects. */
export function calibrate(z: number[], sigma: number, miss: number): [number, number] {
  return [quantile(z, miss / 2) * sigma, quantile(z, 1 - miss / 2) * sigma];
}
const TARGET_MISS = 0.2;
const ADAPT = 0.01;
/** Adaptive conformal inference (Gibbs and Candes, 2021): each miss widens the
 *  next range a little and each hit narrows it. Without it an 80% range held
 *  only 64 to 78% of the time over the last year, because markets had become
 *  rougher than the two years it was calibrated on. */
const adapt = (miss: number, missed: boolean): number => Math.min(0.5, Math.max(0.02, miss + ADAPT * (TARGET_MISS - (missed ? 1 : 0))));

/** Walk forward through history, only ever training on the past. Rows whose
 *  outcome overlaps the test block are purged from training. */
export function walkForward(fs: FeatureSet, h: number): Scored {
  const t = targets(fs, h); const n = fs.days.length;
  const first = fs.days.findIndex((_, i) => usable(fs, i)); const start = first + MIN_TRAIN;
  const names = [...MODELS, 'base'];
  const mk = (): Record<string, number[]> => Object.fromEntries(names.map((m) => [m, [] as number[]]));
  const out: Scored = { idx: [], ret: [], up: [], p: mk(), sigma: mk(), lo: mk(), hi: mk(), miss: {} };
  for (let s = start; s + h < n; s += REFIT) {
    const train: number[] = []; for (let i = first; i + h <= s; i += 1) if (usable(fs, i)) train.push(i);
    const m = fitAll(fs, t, train);
    for (let i = s; i < Math.min(s + REFIT, n - h); i += 1) {
      if (!usable(fs, i)) continue;
      const d = m.dir(fs.X[i]!); const v = m.vol(fs.X[i]!); out.idx.push(i); out.ret.push(t.ret[i]!); out.up.push(t.up[i]!);
      for (const k of MODELS) { out.p[k]!.push(d[k]); out.sigma[k]!.push(Math.exp(v[k]) * Math.sqrt(h)); }
      out.p['base']!.push(m.upRate); out.sigma['base']!.push(fs.baseVol[i]! * Math.sqrt(h));
    }
  }
  for (const k of names) {
    let miss = TARGET_MISS; let settled = 0;
    for (let j = 0; j < out.idx.length; j += 1) {
      // Learn from every forecast that has come due since the last one.
      while (settled < j && out.idx[settled]! + h <= out.idx[j]!) {
        const [lo, hi, r] = [out.lo[k]![settled]!, out.hi[k]![settled]!, out.ret[settled]!];
        if (!Number.isNaN(lo)) miss = adapt(miss, r < lo || r > hi); settled += 1;
      }
      const z: number[] = [];
      for (let q = settled - 1; q >= 0 && z.length < CAL; q -= 1) z.push(out.ret[q]! / out.sigma[k]![q]!);
      const [lo, hi] = z.length >= 100 ? calibrate(z, out.sigma[k]![j]!, miss) : [NaN, NaN];
      out.lo[k]!.push(lo); out.hi[k]!.push(hi);
    }
    // Every scored forecast has an outcome, so the leftovers are known today.
    for (; settled < out.idx.length; settled += 1) miss = adapt(miss, out.ret[settled]! < out.lo[k]![settled]! || out.ret[settled]! > out.hi[k]![settled]!);
    out.miss[k] = miss;
  }
  return out;
}

const logLoss = (p: number, y: number): number => -Math.log(Math.min(Math.max(y ? p : 1 - p, 1e-6), 1));
/** Interval score (Gneiting and Raftery): width, plus ten times any miss.
 *  Rewards a range for being narrow and for being right. */
const intervalScore = (lo: number, hi: number, r: number): number => hi - lo + 10 * Math.max(lo - r, 0) + 10 * Math.max(r - hi, 0);
const avg = (v: number[]): number => v.reduce((s, x) => s + x, 0) / v.length;

export interface Skill { skill: number; low: number; first_half: number; second_half: number; holdout: number; n: number }
/** Improvement over the baseline as a share of the baseline's loss, with a
 *  cautious lower bound. Days are resampled in blocks because overlapping
 *  forecasts are not separate pieces of evidence; the 1% level allows for
 *  five models having been tried. */
export function skillOf(loss: number[], base: number[], h: number): Skill {
  const n = loss.length; const cut = n - HOLDOUT; const half = Math.floor(cut / 2);
  const part = (a: number, b: number): number => 1 - avg(loss.slice(a, b)) / avg(base.slice(a, b));
  const block = Math.max(10, 2 * h); const rand = rng(5); const draws: number[] = [];
  for (let d = 0; d < 1000; d += 1) {
    let l = 0; let b = 0;
    for (let k = 0; k < cut; k += block) { const s = Math.floor(rand() * (cut - block)); for (let j = s; j < s + block; j += 1) { l += loss[j]!; b += base[j]!; } }
    draws.push(1 - l / b);
  }
  const f = (x: number): number => Number(x.toFixed(4));
  return { skill: f(part(0, cut)), low: f(quantile(draws, 0.01)), first_half: f(part(0, half)), second_half: f(part(half, cut)), holdout: f(part(cut, n)), n };
}

export interface Verdict {
  kind: 'direction' | 'range'; model: string; passed: boolean; reason: string;
  skills: Record<string, Skill>;
  /** Extra skill from adding news to the same model. */
  news: Skill; news_helps: boolean;
  hit_rate?: number; base_rate?: number; coverage?: number; base_coverage?: number; holdout_coverage?: number; base_holdout_coverage?: number;
}

function judge(s: Skill): string | null {
  if (s.skill <= 0) return 'it did no better than the baseline';
  if (s.low <= 0) return 'its lead over the baseline is small enough to be luck';
  if (s.first_half <= 0 || s.second_half <= 0) return 'it won in one half of the history and lost in the other';
  if (s.holdout <= 0) return 'it did worse than the baseline over the last year, which it had never seen';
  return null;
}

export function verdicts(o: Scored, h: number): { direction: Verdict; range: Verdict } {
  const best = (sk: Record<string, Skill>): string => MODELS.reduce((a, b) => (sk[b]!.skill > sk[a]!.skill ? b : a));
  const base = o.p['base']!.map((p, i) => logLoss(p, o.up[i]!));
  const dl = Object.fromEntries(MODELS.map((m) => [m, o.p[m]!.map((p, i) => logLoss(p, o.up[i]!))]));
  const ds = Object.fromEntries(MODELS.map((m) => [m, skillOf(dl[m]!, base, h)])); const dm = best(ds); const dwhy = judge(ds[dm]!);
  const newsGain = (l: Record<string, number[]>): Skill => skillOf(
    l['news_linear']!.map((v, i) => v + l['news_trees']![i]!), l['price_linear']!.map((v, i) => v + l['price_trees']![i]!), h);
  const dn = newsGain(dl);

  const ok = o.idx.map((_, i) => i).filter((i) => [...MODELS, 'base'].every((m) => !Number.isNaN(o.lo[m]![i]!)));
  const is = (m: string): number[] => ok.map((i) => intervalScore(o.lo[m]![i]!, o.hi[m]![i]!, o.ret[i]!));
  const rl = Object.fromEntries(MODELS.map((m) => [m, is(m)])); const rb = is('base');
  const rs = Object.fromEntries(MODELS.map((m) => [m, skillOf(rl[m]!, rb, h)])); const rm = best(rs); const rwhy = judge(rs[rm]!); const rn = newsGain(rl);
  const cover = (m: string, rows: number[]): number => Number(avg(rows.map((i) => (o.ret[i]! >= o.lo[m]![i]! && o.ret[i]! <= o.hi[m]![i]! ? 1 : 0))).toFixed(4));
  const say = (why: string | null): string => (why === null ? 'Beat the baseline across the whole history, in both halves, and over the last year it had never seen.' : `Not used: ${why}.`);
  return {
    direction: { kind: 'direction', model: dm, passed: dwhy === null, reason: say(dwhy), skills: ds, news: dn, news_helps: judge(dn) === null,
      hit_rate: Number(avg(o.up.map((y, i) => ((o.p[dm]![i]! > 0.5 ? 1 : 0) === y ? 1 : 0))).toFixed(4)), base_rate: Number(Math.max(avg(o.up), 1 - avg(o.up)).toFixed(4)) },
    range: { kind: 'range', model: rm, passed: rwhy === null, reason: say(rwhy), skills: rs, news: rn, news_helps: judge(rn) === null,
      coverage: cover(rm, ok), base_coverage: cover('base', ok), holdout_coverage: cover(rm, ok.slice(-HOLDOUT)), base_holdout_coverage: cover('base', ok.slice(-HOLDOUT)) },
  };
}

export interface Forecast {
  made_on: string; close: number; horizon: number; p_up: number; p_base: number;
  lo: number; hi: number; range_model: string; direction_model: string;
  drivers: Array<{ feature: string; value: number; effect: number }>;
}
/** What the last full evaluation decided, and the past outcomes it calibrates on. */
export interface Published { direction: string; range: string; calibration: number[]; miss: number }

export function published(o: Scored, v: { direction: Verdict; range: Verdict }): Published {
  const range = v.range.passed ? v.range.model : 'base';
  return { direction: v.direction.passed ? v.direction.model : 'base', range, miss: o.miss[range]!,
    calibration: o.ret.map((r, i) => r / o.sigma[range]![i]!).slice(-CAL) };
}

/** Today's forecast: refit on everything known and publish what passed. Where
 *  a model failed its gate, the baseline is what gets published. */
export function forecastNow(fs: FeatureSet, h: number, pub: Published): Forecast {
  const t = targets(fs, h); const last = fs.days.length - 1; const train: number[] = [];
  for (let i = 0; i + h <= last; i += 1) if (usable(fs, i)) train.push(i);
  const m = fitAll(fs, t, train); const row = fs.X[last]!;
  const sigma = pub.range === 'base' ? fs.baseVol[last]! * Math.sqrt(h)
    : Math.exp(m.vol(row)[pub.range as ModelName]) * Math.sqrt(h);
  const [lo, hi] = calibrate(pub.calibration, sigma, pub.miss);
  const drivers = contributions(m.linear, row).map((effect, j) => ({ feature: fs.names[j]!, value: row[j]!, effect }))
    .filter((d) => Number.isFinite(d.value)).sort((a, b) => Math.abs(b.effect) - Math.abs(a.effect)).slice(0, 6);
  return { made_on: fs.days[last]!, close: fs.close[last]!, horizon: h, p_base: m.upRate,
    p_up: pub.direction === 'base' ? m.upRate : m.dir(row)[pub.direction as ModelName],
    lo: fs.close[last]! * Math.exp(lo), hi: fs.close[last]! * Math.exp(hi), range_model: pub.range, direction_model: pub.direction, drivers };
}
