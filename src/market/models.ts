/* The learners, written out rather than imported. The app has one runtime
 * dependency and these are a few hundred rows by a few dozen columns: ridge
 * regression, ridge logistic regression and gradient-boosted trees, which is
 * still the strongest family on small tables like this one. */

export interface Scaler { mean: number[]; sd: number[] }

/** Standardise on the training rows only; missing becomes the average (0). */
export function fitScaler(X: number[][]): Scaler {
  const p = X[0]!.length; const mean = Array<number>(p).fill(0); const sd = Array<number>(p).fill(1);
  for (let j = 0; j < p; j += 1) {
    let s = 0; let s2 = 0; let c = 0;
    for (const r of X) { const v = r[j]!; if (!Number.isNaN(v)) { s += v; s2 += v * v; c += 1; } }
    if (c > 1) { mean[j] = s / c; sd[j] = Math.sqrt(Math.max(s2 / c - mean[j]! ** 2, 0)) || 1; }
  }
  return { mean, sd };
}
/** Clipped at 4 deviations so one wild day cannot dictate a forecast. */
export const scale = (r: number[], s: Scaler): number[] => r.map((v, j) => (
  Number.isNaN(v) ? 0 : Math.max(-4, Math.min(4, (v - s.mean[j]!) / s.sd[j]!))));

/** Solve A x = b for symmetric positive definite A (Cholesky). */
function solve(A: number[][], b: number[]): number[] {
  const n = b.length; const L = A.map((r) => r.slice());
  for (let i = 0; i < n; i += 1) for (let j = 0; j <= i; j += 1) {
    let s = A[i]![j]!; for (let k = 0; k < j; k += 1) s -= L[i]![k]! * L[j]![k]!;
    L[i]![j] = i === j ? Math.sqrt(Math.max(s, 1e-12)) : s / L[j]![j]!;
  }
  const y = b.slice();
  for (let i = 0; i < n; i += 1) { for (let k = 0; k < i; k += 1) y[i]! -= L[i]![k]! * y[k]!; y[i]! /= L[i]![i]!; }
  for (let i = n - 1; i >= 0; i -= 1) { for (let k = i + 1; k < n; k += 1) y[i]! -= L[k]![i]! * y[k]!; y[i]! /= L[i]![i]!; }
  return y;
}
function normal(Z: number[][], w: number[] | null, t: number[], ridge: number): number[] {
  const p = Z[0]!.length + 1;
  const A = Array.from({ length: p }, () => Array<number>(p).fill(0)); const b = Array<number>(p).fill(0);
  Z.forEach((z, i) => {
    const wi = w ? w[i]! : 1; const r = [1, ...z];
    for (let a = 0; a < p; a += 1) { const v = wi * r[a]!; b[a]! += v * t[i]!; for (let c = 0; c <= a; c += 1) A[a]![c]! += v * r[c]!; }
  });
  for (let a = 0; a < p; a += 1) { for (let c = 0; c < a; c += 1) A[c]![a] = A[a]![c]!; A[a]![a]! += a === 0 ? 1e-6 : ridge; }
  return solve(A, b);
}
export interface Linear { scaler: Scaler; beta: number[]; logistic: boolean }
const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));

export function fitRidge(X: number[][], y: number[], ridge: number): Linear {
  const scaler = fitScaler(X); return { scaler, logistic: false, beta: normal(X.map((r) => scale(r, scaler)), null, y, ridge) };
}
export function fitLogistic(X: number[][], y: number[], ridge: number): Linear {
  const scaler = fitScaler(X); const Z = X.map((r) => scale(r, scaler));
  let beta = Array<number>(Z[0]!.length + 1).fill(0);
  for (let it = 0; it < 12; it += 1) {        // iteratively reweighted least squares
    const eta = Z.map((z) => beta[0]! + z.reduce((s, v, j) => s + v * beta[j + 1]!, 0));
    const p = eta.map(sigmoid); const w = p.map((q) => Math.max(q * (1 - q), 1e-4));
    const next = normal(Z, w, eta.map((e, i) => e + (y[i]! - p[i]!) / w[i]!), ridge);
    const moved = Math.max(...next.map((v, j) => Math.abs(v - beta[j]!))); beta = next;
    if (moved < 1e-5) break;
  }
  return { scaler, beta, logistic: true };
}
export function contributions(m: Linear, row: number[]): number[] {
  return scale(row, m.scaler).map((v, j) => v * m.beta[j + 1]!);
}
export function predictLinear(m: Linear, row: number[]): number {
  const eta = m.beta[0]! + contributions(m, row).reduce((s, v) => s + v, 0);
  return m.logistic ? sigmoid(eta) : eta;
}

/* Gradient boosting: histogram splits, second-order (as in XGBoost and
 * LightGBM), row subsampling, missing values as their own bin. Small trees
 * and heavy regularisation, because daily returns are almost all noise. */
interface Node { f: number; bin: number; left: number; right: number; value: number }
export interface Boosted { edges: number[][]; trees: Node[][]; base: number; logistic: boolean }
const BINS = 24;

export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const binOf = (v: number, e: number[]): number => {
  if (Number.isNaN(v)) return 0;
  let b = 0; while (b < e.length && v > e[b]!) b += 1; return b + 1;
};
export function fitBoosted(
  X: number[][], y: number[], logistic: boolean,
  o = { trees: 120, depth: 3, rate: 0.03, minLeaf: 50, lambda: 20, rows: 0.6, cols: 0.5, seed: 7 },
): Boosted {
  const n = X.length; const p = X[0]!.length; const rand = rng(o.seed);
  const edges = Array.from({ length: p }, (_, j) => {
    const s = X.map((r) => r[j]!).filter((v) => !Number.isNaN(v)).sort((a, b) => a - b); const e: number[] = [];
    for (let b = 1; b < BINS; b += 1) { const v = s[Math.floor((b * s.length) / BINS)]; if (v !== undefined && v !== e[e.length - 1]) e.push(v); }
    return e;
  });
  const B = Array.from({ length: p }, (_, j) => Uint8Array.from(X, (r) => binOf(r[j]!, edges[j]!)));
  const avg = y.reduce((s, v) => s + v, 0) / n;
  const base = logistic ? Math.log(Math.max(avg, 1e-3) / Math.max(1 - avg, 1e-3)) : avg;
  const F = new Float64Array(n).fill(base); const g = new Float64Array(n); const h = new Float64Array(n);
  const trees: Node[][] = [];
  const G = new Float64Array(BINS + 2); const H = new Float64Array(BINS + 2); const C = new Int32Array(BINS + 2);
  for (let t = 0; t < o.trees; t += 1) {
    for (let i = 0; i < n; i += 1) {
      if (logistic) { const q = sigmoid(F[i]!); g[i] = y[i]! - q; h[i] = Math.max(q * (1 - q), 1e-4); }
      else { g[i] = y[i]! - F[i]!; h[i] = 1; }
    }
    const rows: number[] = []; for (let i = 0; i < n; i += 1) if (rand() < o.rows) rows.push(i);
    const cols: number[] = []; for (let j = 0; j < p; j += 1) if (rand() < o.cols) cols.push(j);
    const tree: Node[] = [];
    const grow = (idx: number[], depth: number): number => {
      let sg = 0; let sh = 0; for (const i of idx) { sg += g[i]!; sh += h[i]!; }
      const id = tree.push({ f: -1, bin: 0, left: 0, right: 0, value: (o.rate * sg) / (sh + o.lambda) }) - 1;
      if (depth === 0 || idx.length < 2 * o.minLeaf) return id;
      let best = 1e-6; let bf = -1; let bb = 0; const parent = (sg * sg) / (sh + o.lambda);
      for (const j of cols) {
        G.fill(0); H.fill(0); C.fill(0); const bj = B[j]!;
        for (const i of idx) { const b = bj[i]!; G[b]! += g[i]!; H[b]! += h[i]!; C[b]! += 1; }
        let lg = 0; let lh = 0; let lc = 0;
        for (let b = 0; b <= edges[j]!.length; b += 1) {
          lg += G[b]!; lh += H[b]!; lc += C[b]!;
          if (lc < o.minLeaf || idx.length - lc < o.minLeaf) continue;
          const gain = (lg * lg) / (lh + o.lambda) + ((sg - lg) ** 2) / (sh - lh + o.lambda) - parent;
          if (gain > best) { best = gain; bf = j; bb = b; }
        }
      }
      if (bf < 0) return id;
      const L: number[] = []; const R: number[] = []; for (const i of idx) (B[bf]![i]! <= bb ? L : R).push(i);
      const left = grow(L, depth - 1); const right = grow(R, depth - 1);
      Object.assign(tree[id]!, { f: bf, bin: bb, left, right }); return id;
    };
    grow(rows, o.depth); trees.push(tree);
    for (let i = 0; i < n; i += 1) { let k = 0; while (tree[k]!.f >= 0) k = B[tree[k]!.f]![i]! <= tree[k]!.bin ? tree[k]!.left : tree[k]!.right; F[i]! += tree[k]!.value; }
  }
  return { edges, trees, base, logistic };
}
export function predictBoosted(m: Boosted, row: number[]): number {
  const b = row.map((v, j) => binOf(v, m.edges[j]!)); let f = m.base;
  for (const t of m.trees) { let k = 0; while (t[k]!.f >= 0) k = b[t[k]!.f]! <= t[k]!.bin ? t[k]!.left : t[k]!.right; f += t[k]!.value; }
  return m.logistic ? sigmoid(f) : f;
}
