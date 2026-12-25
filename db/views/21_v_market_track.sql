-- WINDOW 21 — v_market_track
-- Input:  market_forecast, market_bar
-- Output: every forecast beside what then happened
--
-- The outcome is the close `horizon` trading days later, counting only prices
-- in use. NULL until that day arrives: pending is not wrong.

CREATE VIEW v_market_track AS
SELECT
  f.symbol, f.horizon, f.made_on, f.close, f.p_up, f.p_base, f.lo, f.hi,
  f.direction_model, f.range_model,
  o.day                                           AS outcome_day,
  o.close                                         AS outcome_close,
  (o.close / f.close - 1)                         AS outcome_return,
  (o.close BETWEEN f.lo AND f.hi)                 AS inside_range,
  CASE WHEN o.close IS NULL OR f.direction_model = 'base' THEN NULL
       ELSE (o.close > f.close) = (f.p_up > 0.5) END AS direction_right
FROM market_forecast f
LEFT JOIN LATERAL (
  SELECT b.day, b.close FROM market_bar b
   WHERE b.symbol = f.symbol AND b.day > f.made_on AND b.quarantined IS NULL
   ORDER BY b.day OFFSET f.horizon - 1 LIMIT 1
) o ON true;
