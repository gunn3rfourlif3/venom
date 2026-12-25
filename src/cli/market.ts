import { gunzipSync } from 'node:zlib';
import { readFile } from 'node:fs/promises';
import { pool, withTransaction } from '../db.js';
import { recorded } from '../sources/promote.js';
import { INSTRUMENTS, TARGETS, fetchBars, quarantine, type Bar } from '../market/prices.js';
import { fetchToneDay, type ToneRow } from '../market/gdelt.js';
import { buildFeatures, type FeatureSet, type ToneDay } from '../market/features.js';
import { HORIZONS, forecastNow, published, verdicts, walkForward, type Published } from '../market/evaluate.js';
import { lagProfile, rollingCorrelation } from '../market/correlate.js';

/* Market signal, end to end.
 *
 *   npm run market                prices, news, today's forecasts
 *   npm run market -- --evaluate  and re-run the full history test now
 *
 * The history test runs by itself when the last one is a week old, the same
 * rhythm as Wallee's weekly tuning. Forecasts are made every day from
 * whatever that test last approved.
 */

const START = '2016-12-01';
const DAY = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

async function syncPrices(): Promise<number> {
  let total = 0; const failed: string[] = [];
  for (const i of INSTRUMENTS) {
    try {
      const bars = quarantine(await fetchBars(i, START));
      if (bars.length === 0) throw new Error('no prices returned');
      const { rowCount } = await pool.query(
        `INSERT INTO market_bar (symbol, day, open, high, low, close, volume, source, quarantined)
         SELECT $1, * FROM unnest($2::date[], $3::float8[], $4::float8[], $5::float8[], $6::float8[], $7::float8[], $8::text[], $9::text[])
         ON CONFLICT (symbol, day) DO UPDATE SET open = EXCLUDED.open, high = EXCLUDED.high, low = EXCLUDED.low,
           close = EXCLUDED.close, volume = EXCLUDED.volume, quarantined = EXCLUDED.quarantined, ingested_at = now()
         WHERE (market_bar.close, market_bar.quarantined) IS DISTINCT FROM (EXCLUDED.close, EXCLUDED.quarantined)`,
        [i.symbol, bars.map((b) => b.day), bars.map((b) => b.open), bars.map((b) => b.high), bars.map((b) => b.low),
          bars.map((b) => b.close), bars.map((b) => b.volume), bars.map(() => i.source), bars.map((b) => b.quarantined)]);
      total += rowCount ?? 0;
      const bad = bars.filter((b) => b.quarantined);
      console.log(`  ${i.symbol.padEnd(6)} ${bars.length} days to ${bars[bars.length - 1]!.day}${bad.length ? `, ${bad.length} set aside: ${bad.map((b) => b.day).join(', ')}` : ''}`);
    } catch (error) { failed.push(`${i.symbol}: ${(error as Error).message}`); }
  }
  // One feed being down leaves its old prices in place; all of them is a failure.
  for (const f of failed) console.error(`  ! ${f}`);
  if (failed.length === INSTRUMENTS.length) throw new Error(failed[0]);
  return total;
}

async function writeTone(rows: ToneRow[]): Promise<void> {
  if (rows.length === 0) return;
  await pool.query(
    `INSERT INTO news_tone (topic, day, articles, events, tone, goldstein)
     SELECT * FROM unnest($1::text[], $2::date[], $3::int[], $4::int[], $5::float8[], $6::float8[])
     ON CONFLICT (topic, day) DO UPDATE SET articles = EXCLUDED.articles, events = EXCLUDED.events,
       tone = EXCLUDED.tone, goldstein = EXCLUDED.goldstein`,
    [rows.map((r) => r.topic), rows.map((r) => r.day), rows.map((r) => r.articles),
      rows.map((r) => r.events), rows.map((r) => r.tone), rows.map((r) => r.goldstein)]);
}

/** Ten years of tone ship with the app, already reduced to daily averages.
 *  Rebuilding them means reading some 30 GB of event files. */
async function seedTone(): Promise<number> {
  const { rows: [c] } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM news_tone');
  if (c!.n > 0) return 0;
  const csv = gunzipSync(await readFile('db/market/news_tone.csv.gz')).toString('utf8').trim().split('\n').slice(1);
  const rows = csv.map((l) => { const [topic, day, articles, events, tone, goldstein] = l.split(',');
    return { topic, day, articles: Number(articles), events: Number(events), tone: Number(tone), goldstein: Number(goldstein) } as ToneRow; });
  for (let i = 0; i < rows.length; i += 5000) await writeTone(rows.slice(i, i + 5000));
  console.log(`  loaded ${rows.length} topic-days of history`);
  return rows.length;
}

async function syncTone(): Promise<number> {
  const seeded = await seedTone();
  const { rows } = await pool.query<{ day: string }>("SELECT DISTINCT day::text AS day FROM news_tone WHERE day > CURRENT_DATE - 400");
  const have = new Set(rows.map((r) => r.day));
  const latest = [...have].sort().pop() ?? START;
  // Everything since the last stored day, plus recent holes: a file published
  // late would otherwise never be asked for again.
  let got = 0; const todo: string[] = [];
  const from = Math.min(Date.parse(latest) + DAY, Date.now() - 14 * DAY);
  for (let t = from; t < Date.now() - DAY / 2; t += DAY) if (!have.has(iso(t)) && iso(t) < iso(Date.now())) todo.push(iso(t));
  const missing: string[] = [];
  for (const day of todo) { const r = await fetchToneDay(day); if (r) { await writeTone(r); got += r.length; } else missing.push(day); }
  console.log(`  ${todo.length - missing.length} new days${missing.length ? `, not published: ${missing.join(', ')}` : ''}`);
  return seeded + got;
}

async function load(): Promise<{ bars: Record<string, Bar[]>; news: Record<string, ToneDay[]> }> {
  const bars: Record<string, Bar[]> = {}; const news: Record<string, ToneDay[]> = {};
  for (const r of (await pool.query<Bar & { symbol: string }>(
    `SELECT symbol, day::text AS day, open, high, low, close, volume FROM market_bar
      WHERE quarantined IS NULL ORDER BY symbol, day`)).rows) (bars[r.symbol] ??= []).push(r);
  for (const r of (await pool.query<ToneDay & { topic: string }>(
    'SELECT topic, day::text AS day, tone, articles FROM news_tone ORDER BY topic, day')).rows) (news[r.topic] ??= []).push(r);
  /* Xnith's own collected mood joins the comparison as a topic once it has
     history. Synthetic rows are excluded here as everywhere. */
  news['xnith'] = (await pool.query<ToneDay>(
    `SELECT observed_on::text AS day, (sum(net_sentiment * mentions) / NULLIF(sum(mentions), 0))::float8 AS tone,
            sum(mentions)::int AS articles
       FROM issue_signal WHERE source <> 'SYNTHETIC' GROUP BY observed_on HAVING sum(mentions) > 0 ORDER BY 1`)).rows;
  return { bars, news };
}

const evaluateNow = process.argv.includes('--evaluate'); const started = Date.now(); let problems = 0;
for (const [label, id, work] of [['prices', 'market_prices', syncPrices], ['news tone', 'gdelt_events', syncTone]] as const) {
  console.log(`── ${label} ──`);
  const { run } = await recorded(id, async () => { const kept = await work(); return { result: kept, seen: kept, kept }; });
  if (!run.ok) { problems += 1; console.error(`  ${label} failed: ${run.error}`); }
}

const { bars, news } = await load();
const { rows: [age] } = await pool.query<{ stale: boolean }>(
  "SELECT COALESCE(max(ran_at) < now() - interval '7 days', true) AS stale FROM market_verdict");
const pick = <T,>(o: Record<string, T[]>, keys: string[]): Record<string, T[]> => Object.fromEntries(keys.filter((k) => o[k]?.length).map((k) => [k, o[k]!]));

for (const i of TARGETS) {
  const own = bars[i.symbol];
  if (!own || own.length < 1500) { console.error(`${i.symbol}: ${own?.length ?? 0} days of prices, need 1500`); problems += 1; continue; }
  const fs: FeatureSet = buildFeatures(own, pick(bars, i.drivers), pick(news, i.topics));

  if (evaluateNow || age!.stale) {
    console.log(`── testing ${i.name} ──`);
    const results = HORIZONS.map((h) => { const o = walkForward(fs, h); return { h, o, v: verdicts(o, h) }; });
    const links = [...i.topics, 'xnith'].flatMap((topic) => {
      const p = news[topic]?.length ? lagProfile(own, news[topic]!, topic, i.topics.length) : null;
      return p ? [{ topic, p, r: rollingCorrelation(own, news[topic]!) }] : [];
    });
    await withTransaction(async (c) => {
      for (const { h, o, v } of results) for (const x of [v.direction, v.range]) {
        await c.query(`INSERT INTO market_verdict (as_of, symbol, horizon, kind, model, passed, reason, detail, calibration)
                       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [fs.days[fs.days.length - 1], i.symbol, h, x.kind, x.model, x.passed, x.reason,
          JSON.stringify({ skills: x.skills, news: x.news, news_helps: x.news_helps, hit_rate: x.hit_rate, base_rate: x.base_rate,
            coverage: x.coverage, base_coverage: x.base_coverage, holdout_coverage: x.holdout_coverage, base_holdout_coverage: x.base_holdout_coverage, miss: x.kind === 'range' ? published(o, v).miss : undefined,
            tested_from: fs.days[o.idx[0]!], tested: o.idx.length }),
          x.kind === 'range' ? published(o, v).calibration : null]);
        console.log(`  ${String(h).padStart(2)} days ${x.kind.padEnd(9)} ${x.passed ? 'PASSED' : 'failed'}  ${x.model}: ${x.reason}`);
      }
      await c.query('DELETE FROM market_link WHERE symbol = $1', [i.symbol]);
      for (const l of links) await c.query('INSERT INTO market_link VALUES ($1,$2,$3,$4,$5)',
        [i.symbol, l.topic, fs.days[fs.days.length - 1], JSON.stringify(l.p), JSON.stringify(l.r)]);
    });
  }

  for (const h of HORIZONS) {
    const { rows } = await pool.query<{ kind: string; passed: boolean; model: string; calibration: number[] | null; miss: number | null }>(
      `SELECT DISTINCT ON (kind) kind, passed, model, calibration, (detail->>'miss')::float8 AS miss FROM market_verdict
        WHERE symbol = $1 AND horizon = $2 ORDER BY kind, ran_at DESC, verdict_id DESC`, [i.symbol, h]);
    const d = rows.find((r) => r.kind === 'direction'); const r = rows.find((x) => x.kind === 'range');
    if (!d || !r?.calibration) continue;
    const pub: Published = { direction: d.passed ? d.model : 'base', range: r.passed ? r.model : 'base', calibration: r.calibration, miss: r.miss ?? 0.2 };
    const f = forecastNow(fs, h, pub);
    const { rowCount } = await pool.query(
      `INSERT INTO market_forecast (symbol, horizon, made_on, close, p_up, p_base, lo, hi, direction_model, range_model, drivers)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
      [i.symbol, h, f.made_on, f.close, f.p_up, f.p_base, f.lo, f.hi, f.direction_model, f.range_model, JSON.stringify(f.drivers)]);
    console.log(`${i.symbol} ${h}d from ${f.made_on}: ${f.lo.toFixed(2)} to ${f.hi.toFixed(2)}, up ${(100 * f.p_up).toFixed(1)}%${rowCount ? '' : ' (already on record)'}`);
  }
}
await pool.end();
console.log(`market finished in ${Math.round((Date.now() - started) / 1000)}s`);
process.exit(problems > 0 ? 1 : 0);
