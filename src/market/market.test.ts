import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { test } from 'node:test';
import { quarantine, type Bar } from './prices.js';
import { summarise, unzipSingle } from './gdelt.js';
import { buildFeatures, type ToneDay } from './features.js';
import { lagProfile } from './correlate.js';
import { verdicts, walkForward } from './evaluate.js';
import { rng } from './models.js';

/* The failures that matter here do not crash. They make a model look good.
 * Most of these tests are about the past not being able to see the future. */

const gauss = (r: () => number): number => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
function daysFrom(start: string, n: number, weekends = false): string[] {
  const out: string[] = [];
  for (let t = Date.parse(start); out.length < n; t += 86_400_000) { const w = new Date(t).getUTCDay(); if (weekends || (w !== 0 && w !== 6)) out.push(new Date(t).toISOString().slice(0, 10)); }
  return out;
}
function series(days: string[], ret: (i: number) => number, start = 100): Bar[] {
  let c = start; return days.map((day, i) => { const o = c; c *= Math.exp(ret(i)); return { day, open: o, close: c, high: Math.max(o, c) * 1.002, low: Math.min(o, c) * 0.998, volume: 1 }; });
}

test('a bad print is set aside and a real crash is not', () => {
  const r = rng(1); const d = daysFrom('2024-01-01', 200); const b = series(d, () => 0.01 * gauss(r));
  const bad = b.map((x, i) => (i === 120 ? { ...x, close: x.close / 500 } : x));
  assert.deepEqual(quarantine(bad).filter((x) => x.quarantined).map((x) => x.day), [d[120]]);
  // March 2020 in shape: days of 5 to 8%, then -10% and +9%.
  const crash = series(d, (i) => ({ 115: -0.075, 116: 0.048, 117: -0.05, 118: -0.1, 119: 0.09, 120: -0.12 } as Record<number, number>)[i] ?? 0.004 * gauss(r));
  assert.equal(quarantine(crash).filter((x) => x.quarantined).length, 0);
});

test('an extreme newest price waits for confirmation', () => {
  const r = rng(2); const d = daysFrom('2024-01-01', 100); const b = series(d, () => 0.008 * gauss(r)); b[99] = { ...b[99]!, close: b[98]!.close * 0.7 };
  assert.match(quarantine(b)[99]!.quarantined ?? '', /waiting/);
});

test('an article with many events counts once, and only South African rows count', () => {
  const row = (o: Record<number, string>): string => Array.from({ length: 58 }, (_, i) => o[i] ?? '').join('\t');
  const sa = (url: string, tone: string, root = '04', type = ''): string => row({ 12: type, 28: root, 30: '1', 34: tone, 51: 'SF', 57: url });
  const tsv = [sa('a', '-6', '14'), sa('a', '-6'), sa('a', '-6'), sa('b', '2', '04', 'GOV'), row({ 28: '04', 30: '1', 34: '10', 51: 'US', 57: 'c' })].join('\n');
  const body = deflateRawSync(Buffer.from(tsv)); const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10); central.writeUInt32LE(body.length, 20);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt32LE(30 + body.length, 16);
  const rows = Object.fromEntries(summarise(unzipSingle(Buffer.concat([local, body, central, end])), '2026-01-01').map((x) => [x.topic, x]));
  assert.deepEqual([rows['all']!.articles, rows['all']!.events, rows['all']!.tone], [2, 4, -2]);
  assert.equal(rows['unrest']!.articles, 1); assert.equal(rows['government']!.tone, 2); assert.equal(rows['world']!.events, 5);
});

test('no feature can see past its moment', () => {
  const r = rng(3); const d = daysFrom('2022-01-03', 400); const own = series(d, () => 0.01 * gauss(r)); const spx = series(d, () => 0.01 * gauss(r));
  const news: ToneDay[] = daysFrom('2022-01-01', 580, true).map((day) => ({ day, tone: gauss(r), articles: 50 })); const T = 350;
  const base = buildFeatures(own, { SPX: spx }, { all: news }).X[T]!;
  const later = buildFeatures(own.map((b, i) => (i > T ? { ...b, close: b.close * 3 } : b)), { SPX: spx }, { all: news }).X[T]!;
  assert.deepEqual(later, base, 'own future prices leaked');
  // Same-day New York close and same-day news are not known at the JSE close.
  assert.deepEqual(buildFeatures(own, { SPX: spx.map((b, i) => (i >= T ? { ...b, close: b.close * 3 } : b)) }, { all: news }).X[T], base, 'same-day driver leaked');
  assert.deepEqual(buildFeatures(own, { SPX: spx }, { all: news.map((n) => (n.day >= d[T]! ? { ...n, tone: 99, articles: 9999 } : n)) }).X[T], base, 'same-day news leaked');
  assert.notDeepEqual(buildFeatures(own, { SPX: spx.map((b, i) => (i === T - 1 ? { ...b, close: b.close * 3 } : b)) }, { all: news }).X[T], base, 'yesterday should count');
});

test('noise earns no direction forecast; a real planted link does, and is credited to news', () => {
  const r = rng(4); const d = daysFrom('2018-01-01', 1700); const all = daysFrom('2017-12-20', 2420, true);
  const news: ToneDay[] = all.map((day) => ({ day, tone: gauss(r), articles: 50 })); const tone = new Map(news.map((n) => [n.day, n.tone]));
  const noise = buildFeatures(series(d, () => 0.01 * gauss(r)), {}, { all: news }); const v0 = verdicts(walkForward(noise, 1), 1);
  assert.equal(v0.direction.passed, false);
  // Tomorrow's return leans on the news published by today: exactly what is hoped for.
  const linked = series(d, (i) => { const t = Date.parse(d[Math.max(0, i - 1)]!); let s = 0; for (let k = 1; k <= 3; k += 1) s += tone.get(new Date(t - k * 86_400_000).toISOString().slice(0, 10)) ?? 0; return 0.006 * s + 0.01 * gauss(r); });
  const v1 = verdicts(walkForward(buildFeatures(linked, {}, { all: news }), 1), 1);
  assert.equal(v1.direction.passed, true, v1.direction.reason); assert.equal(v1.direction.news_helps, true);
  assert.ok(Math.abs(v0.range.base_coverage! - 0.8) < 0.04, `80% range held ${v0.range.base_coverage}`);
});

test('forecasts already made do not change when the future does', () => {
  const r = rng(5); const d = daysFrom('2019-01-01', 1250); const b = series(d, () => 0.01 * gauss(r)); const cut = 1180;
  const a = walkForward(buildFeatures(b, {}, {}), 5); const c = walkForward(buildFeatures(b.map((x, i) => (i > cut ? { ...x, close: x.close * 2 } : x)), {}, {}), 5);
  const k = a.idx.findIndex((i) => i + 5 > cut - 63); assert.ok(k > 50);
  assert.deepEqual(a.p['blend']!.slice(0, k), c.p['blend']!.slice(0, k)); assert.deepEqual(a.hi['blend']!.slice(0, k), c.hi['blend']!.slice(0, k));
});

test('the lag profile finds a planted two-day lead and ignores noise', () => {
  const r = rng(6); const d = daysFrom('2020-01-01', 900); const news = d.map((day) => ({ day, tone: gauss(r), articles: 10 }));
  const hit = lagProfile(series(d, (i) => 0.004 * (news[i - 2]?.tone ?? 0) + 0.01 * gauss(r)), news, 'all')!;
  assert.equal(hit.best_lag, 2); assert.ok(hit.p < 0.01);
  assert.ok(lagProfile(series(d, () => 0.01 * gauss(r)), news, 'all')!.p > 0.05);
});
