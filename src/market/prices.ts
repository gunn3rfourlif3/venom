/* Daily prices. The client and its retry behaviour are carried over from
 * Wallee's data.py: Binance public klines for BTC, exactly as Wallee uses
 * them, plus Yahoo's chart endpoint for the JSE, the rand and the global
 * drivers, which Wallee has no need of.
 *
 * Yahoo's endpoint is unofficial and free. It is good enough to study and
 * forecast from; it is not a feed to trade or resell on. If it goes away,
 * only fetchYahoo has to change.
 */

export interface Bar {
  day: string; open: number; high: number; low: number; close: number; volume: number;
}
export interface CheckedBar extends Bar { quarantined: string | null }

export interface Instrument {
  symbol: string; name: string; short: string;
  source: 'yahoo' | 'binance'; ticker: string;
  role: 'target' | 'driver';
  /** Sentiment topics allowed into this instrument's model. */
  topics: string[];
  /** Other symbols whose lagged moves are allowed in. */
  drivers: string[];
}

const SA = ['all', 'government', 'business', 'unrest', 'conflict', 'world'];
export const INSTRUMENTS: Instrument[] = [
  { symbol: 'JSE', name: 'JSE All Share', short: 'All Share', source: 'yahoo', ticker: '^J203.JO',
    role: 'target', topics: SA, drivers: ['SPX', 'EEM', 'ZAR', 'GOLD', 'BRENT', 'VIX'] },
  { symbol: 'FIN', name: 'JSE Financials (Satrix FINI)', short: 'Financials', source: 'yahoo', ticker: 'STXFIN.JO',
    role: 'target', topics: SA, drivers: ['SPX', 'EEM', 'ZAR', 'GOLD', 'BRENT', 'VIX'] },
  { symbol: 'ZAR', name: 'US dollar in rand', short: 'USD/ZAR', source: 'yahoo', ticker: 'ZAR=X',
    role: 'target', topics: SA, drivers: ['SPX', 'EEM', 'JSE', 'GOLD', 'BRENT', 'VIX'] },
  { symbol: 'BTC', name: 'Bitcoin in US dollars', short: 'BTC', source: 'binance', ticker: 'BTCUSDT',
    role: 'target', topics: ['world'], drivers: ['SPX', 'GOLD', 'VIX'] },
  { symbol: 'SPX', name: 'S&P 500', short: 'S&P 500', source: 'yahoo', ticker: '^GSPC', role: 'driver', topics: [], drivers: [] },
  { symbol: 'EEM', name: 'Emerging markets', short: 'Emerging markets', source: 'yahoo', ticker: 'EEM', role: 'driver', topics: [], drivers: [] },
  { symbol: 'VIX', name: 'US volatility index', short: 'VIX', source: 'yahoo', ticker: '^VIX', role: 'driver', topics: [], drivers: [] },
  { symbol: 'GOLD', name: 'Gold', short: 'Gold', source: 'yahoo', ticker: 'GC=F', role: 'driver', topics: [], drivers: [] },
  { symbol: 'BRENT', name: 'Brent crude', short: 'Brent oil', source: 'yahoo', ticker: 'BZ=F', role: 'driver', topics: [], drivers: [] },
];
export const TARGETS = INSTRUMENTS.filter((i) => i.role === 'target');

async function getJson(url: string): Promise<unknown> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; Xnith)' }, signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (error) {
      if (attempt >= 3) throw error;
      await new Promise((ok) => { setTimeout(ok, 1000 * 2 ** attempt); });
    }
  }
}

async function fetchYahoo(ticker: string, fromMs: number): Promise<Bar[]> {
  const p1 = Math.floor(fromMs / 1000); const p2 = Math.floor(Date.now() / 1000);
  const body = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${
    encodeURIComponent(ticker)}?period1=${p1}&period2=${p2}&interval=1d`) as {
    chart: { result: Array<{ meta: { gmtoffset: number }; timestamp?: number[];
      indicators: { quote: Array<Record<'open' | 'high' | 'low' | 'close' | 'volume', Array<number | null>>> } }> } };
  const r = body.chart.result[0];
  if (!r?.timestamp) return [];
  const q = r.indicators.quote[0]!;
  const bars = new Map<string, Bar>();
  r.timestamp.forEach((t, i) => {
    const close = q.close[i];
    if (close == null || !(close > 0)) return;
    // The exchange's own calendar day, not UTC's.
    const day = new Date((t + r.meta.gmtoffset) * 1000).toISOString().slice(0, 10);
    bars.set(day, { day, close, open: q.open[i] ?? close, high: q.high[i] ?? close,
      low: q.low[i] ?? close, volume: q.volume[i] ?? 0 });
  });
  return [...bars.values()];
}

async function fetchBinance(symbol: string, fromMs: number): Promise<Bar[]> {
  const bars: Bar[] = [];
  for (let cursor = fromMs; cursor < Date.now();) {
    const rows = await getJson('https://data-api.binance.vision/api/v3/klines'
      + `?symbol=${symbol}&interval=1d&startTime=${cursor}&limit=1000`) as Array<[number, ...string[]]>;
    if (rows.length === 0) break;
    for (const k of rows) {
      bars.push({ day: new Date(k[0]).toISOString().slice(0, 10), open: Number(k[1]),
        high: Number(k[2]), low: Number(k[3]), close: Number(k[4]), volume: Number(k[5]) });
    }
    cursor = rows[rows.length - 1]![0] + 86_400_000;
  }
  return bars;
}

/** Daily bars since `from`, finished days only: today's bar is still moving
 *  and a model trained on closes must never be handed a price that isn't one. */
export async function fetchBars(i: Instrument, from: string): Promise<Bar[]> {
  const ms = Date.parse(`${from}T00:00:00Z`);
  const bars = i.source === 'binance' ? await fetchBinance(i.ticker, ms) : await fetchYahoo(i.ticker, ms);
  const today = new Date().toISOString().slice(0, 10);
  return bars.filter((b) => b.day >= from && b.day < today).sort((a, b) => a.day.localeCompare(b.day));
}

/** Set aside prices that cannot be real.
 *
 *  The free feed carries bad prints. On 23 July 2025 it has the JSE All Share
 *  closing at 179.8, between 99,324 and 99,971. Wallee met the same thing in
 *  Hyperliquid's listing candles. One such print is a 555-fold return, enough
 *  to own every correlation and every fitted weight in the system.
 *
 *  The test is a jump five times bigger than any in the last sixty days, that
 *  the next bars take straight back. Both halves matter. An earlier version
 *  compared against the typical day instead of the largest and threw out
 *  12 March 2020, when the S&P really did fall 10% and recover the next day.
 *  Real panics come after big days; a bad print comes out of nowhere. The newest bar has no
 *  successor, so an extreme one is held back until tomorrow confirms it.
 *  Nothing is deleted; the bar is stored with the reason it is not used. */
export function quarantine(bars: Bar[]): CheckedBar[] {
  const out: CheckedBar[] = bars.map((b) => ({ ...b, quarantined: null }));
  const good: number[] = [];
  for (let i = 0; i < out.length; i += 1) {
    const c = out[i]!.close;
    if (good.length >= 20) {
      const recent = good.slice(-60);
      const moves = recent.slice(1).map((v, k) => Math.abs(Math.log(v / recent[k]!))).sort((a, b) => a - b);
      const largest = Math.max(moves[moves.length - 1]!, 0.005);
      const last = good[good.length - 1]!;
      const jump = Math.log(c / last);
      if (Math.abs(jump) > Math.max(5 * largest, 0.08)) {
        const next = out.slice(i + 1, i + 4).map((b) => Math.abs(Math.log(b.close / last)));
        if (next.length === 0) out[i]!.quarantined = 'extreme move, waiting for the next close to confirm it';
        else if (Math.min(...next) < 0.25 * Math.abs(jump)) {
          out[i]!.quarantined = `bad print: ${(100 * (Math.exp(jump) - 1)).toFixed(0)}% move that was undone straight after`;
        }
      }
    }
    if (out[i]!.quarantined === null) good.push(c);
  }
  return out;
}
