# Market signal

Does South African news move with the JSE, the rand or Bitcoin, and is that
any use for a forecast? Built 25 December 2026, with tools carried over from
Wallee. Screen: **Market signal**. Job: `npm run market`.

## What was found

Ten years of daily prices and news tone, December 2016 to December 2026.
About 1 550 to 2 470 forecasts per test, each made using only what was known then.

| Question | Answer |
|---|---|
| Does news tone lead or follow the market? | No link found, for 19 topic and market pairs. The strongest was 0.06 where 1 is perfect. |
| Can direction be forecast? | No. None of 12 tests beat the plain share of up days by more than luck. |
| Can the likely range be forecast? | Often. 7 of 12 beat RiskMetrics volatility, by 3 to 9%. |
| Does news improve the range? | One case, Bitcoin over a week, by 0.4%. With this many tests, one small win is weak evidence. |

Ranges in use: All Share 1 day, 1 week, 1 month. Financials 1 week, 1 month.
Bitcoin 1 week, 1 month. The rest show the baseline range, calibrated the same
way. No direction forecast is published anywhere.

This is what the evidence supports, so it is what the screen says. The weekly
test will publish a direction forecast if one ever earns it.

## How it works

| Step | File | Taken from Wallee |
|---|---|---|
| Prices, bad-print filter | `src/market/prices.ts` | `data.py`: Binance client, retries, junk-candle idea |
| News tone | `src/market/gdelt.ts` | |
| Indicators | `src/market/indicators.ts` | `indicators.py`: EMA, ATR, ADX, range, rate of change |
| What the model may know | `src/market/features.ts` | the causal rule |
| Ridge, logistic, boosted trees | `src/market/models.ts` | |
| Testing and the gate | `src/market/evaluate.ts` | `improve.py`: halves, unseen data, keep only clear wins |
| Links and leads | `src/market/correlate.ts` | |

**The clock.** A forecast is made after the close. It sees its own prices to
that day, other markets to the day before (New York shuts after Johannesburg)
and news to the day before. The tests in `market.test.ts` fail if that slips.

**The gate.** A model is used only if its lead over the baseline survives a 1%
luck test, holds in both halves of the history, and holds over the last 250
days, which take no part in choosing it.

**Calibration.** Ranges adapt: a miss widens the next one, a hit narrows it.
This was added after seeing that plain calibration held only 64 to 78% of the
time over the last year. So the last year was looked at once before the final
method was fixed, and its figures are a little flattering. The track record,
which cannot be edited, is the clean test. It starts on 24 December 2026.

**Tried and left out: Chronos-2**, a 120-million-parameter time-series model.
On the same days it was better on some one-month ranges, worse on one-day
ranges, and no better than the baseline on direction. Not worth its memory on
this server.

## Running it

- The daily sweep runs it. It takes seconds, or about 3 minutes once a week
  when it repeats the full test.
- `npm run market -- --evaluate` repeats the full test now.
- Ten years of tone ship in `db/market/news_tone.csv.gz` (250 KB). The first
  run loads them; rebuilding would mean reading about 30 GB.

## Limits

- **Yahoo's price feed is unofficial and not licensed for resale.** A paid
  product needs a licensed JSE feed. Only `fetchYahoo` would change.
- Tone is a word-list score of the press, not a survey of the public.
- Xnith's own collected mood joins as a seventh topic once it has 120 trading
  days of real, non-synthetic rows.
- Not financial advice. Offering forecasts to the public as a product may need
  an FSCA licence; take legal advice first.
