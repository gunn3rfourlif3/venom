import { pool } from '../db.js';
import { TARGETS } from '../market/prices.js';
import { TOPICS } from '../market/gdelt.js';
import { MODEL_LABEL } from '../market/evaluate.js';
import { moodSeries } from '../market/correlate.js';
import type { ToneDay } from '../market/features.js';
import { HttpError, json, type Ctx } from './http.js';

/* One read for the Market signal screen. Every figure was computed by
 * `npm run market` and is stored; nothing is modelled while a request waits. */
export async function getMarket(ctx: Ctx): Promise<void> {
  const symbol = ctx.url.searchParams.get('symbol') ?? 'JSE';
  const inst = TARGETS.find((t) => t.symbol === symbol);
  if (!inst) throw new HttpError(400, `symbol must be one of: ${TARGETS.map((t) => t.symbol).join(', ')}`);

  const [bars, bad, tone, links, verdicts, forecasts, track] = await Promise.all([
    pool.query<{ day: string; close: number }>(
      'SELECT day::text AS day, close FROM market_bar WHERE symbol = $1 AND quarantined IS NULL ORDER BY day', [symbol]),
    pool.query('SELECT day::text AS day, close, quarantined AS reason FROM market_bar WHERE symbol = $1 AND quarantined IS NOT NULL ORDER BY day', [symbol]),
    pool.query<ToneDay>('SELECT day::text AS day, tone, articles FROM news_tone WHERE topic = $1 ORDER BY day', [inst.topics[0]]),
    pool.query('SELECT topic, as_of::text AS as_of, profile, rolling FROM market_link WHERE symbol = $1', [symbol]),
    pool.query(`SELECT DISTINCT ON (horizon, kind) horizon, kind, model, passed, reason, detail, ran_at, as_of::text AS as_of
                  FROM market_verdict WHERE symbol = $1 ORDER BY horizon, kind, ran_at DESC, verdict_id DESC`, [symbol]),
    pool.query(`SELECT DISTINCT ON (horizon) horizon, made_on::text AS made_on, made_at, close, p_up, p_base, lo, hi, direction_model, range_model, drivers
                  FROM market_forecast WHERE symbol = $1 ORDER BY horizon, made_on DESC`, [symbol]),
    pool.query(`SELECT horizon, made_on::text AS made_on, close, p_up, lo, hi, direction_model, outcome_day::text AS outcome_day,
                       outcome_close, outcome_return, inside_range, direction_right
                  FROM v_market_track WHERE symbol = $1 ORDER BY made_on DESC, horizon LIMIT 60`, [symbol]),
  ]);
  const mood = moodSeries(tone.rows); const days = [...mood.keys()].sort(); let k = -1;
  json(ctx.res, 200, {
    as_of: bars.rows[bars.rows.length - 1]?.day ?? null,
    markets: TARGETS.map((t) => ({ symbol: t.symbol, short: t.short })),
    symbol, name: inst.name, mood_topic: TOPICS[inst.topics[0] as keyof typeof TOPICS],
    mood_as_of: days[days.length - 1] ?? null, mood_now: days.length ? mood.get(days[days.length - 1]!) : null,
    // [day, close, mood known by then or null]
    series: bars.rows.map((b) => {
      while (k + 1 < days.length && days[k + 1]! <= b.day) k += 1;
      const fresh = k >= 0 && Date.parse(b.day) - Date.parse(days[k]!) <= 4 * 86_400_000;
      return [b.day, b.close, fresh ? mood.get(days[k]!)! : null];
    }),
    set_aside: bad.rows,
    links: links.rows.map((l) => ({ ...l, label: l.topic === 'xnith' ? "Xnith's own signals" : TOPICS[l.topic as keyof typeof TOPICS] })),
    verdicts: verdicts.rows.map((v) => ({ ...v, model_label: MODEL_LABEL[v.model] ?? v.model })),
    forecasts: forecasts.rows, track: track.rows,
  });
}
