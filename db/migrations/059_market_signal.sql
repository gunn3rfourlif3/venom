-- Market signal: daily prices, daily news tone, and what the model made of them.
--
-- WHAT IS STORED AND WHAT IS NOT. Prices are public closes. News tone is a
-- count and an average per topic per day, never an article, a headline or a
-- name: the rule issue_signal has kept since migration 017.
--
-- A FORECAST IS WRITTEN ONCE. market_forecast has no update path in the code,
-- and a trigger refuses one here. A track record that can be edited after the
-- outcome is known is not a track record.
--
-- HOW A MARKET MODEL FAILS. Not by crashing. By publishing a confident number
-- that is worth nothing. So market_verdict stores whether each model beat its
-- baseline, and the screen shows the failures as plainly as the passes.

CREATE TABLE market_bar (
  symbol       text    NOT NULL,
  day          date    NOT NULL,
  open         double precision NOT NULL,
  high         double precision NOT NULL,
  low          double precision NOT NULL,
  close        double precision NOT NULL CHECK (close > 0),
  volume       double precision NOT NULL DEFAULT 0,
  source       text    NOT NULL,
  -- Why this price is not used, or NULL when it is. The free feed carries bad
  -- prints: it has the All Share at 179.8 on 23 July 2025, between two days
  -- near 99 500. Kept, marked and left out, rather than silently deleted.
  quarantined  text,
  ingested_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (symbol, day)
);

CREATE TABLE news_tone (
  topic        text    NOT NULL,
  day          date    NOT NULL,
  articles     integer NOT NULL CHECK (articles >= 0),
  events       integer NOT NULL CHECK (events >= 0),
  tone         double precision NOT NULL,
  goldstein    double precision NOT NULL,
  source       text    NOT NULL DEFAULT 'gdelt_events',
  PRIMARY KEY (topic, day)
);
COMMENT ON TABLE news_tone IS
  'Daily press tone by topic. Counts and averages only: never articles, names or quotes.';

CREATE TABLE market_verdict (
  verdict_id   bigserial   PRIMARY KEY,
  ran_at       timestamptz NOT NULL DEFAULT now(),
  as_of        date        NOT NULL,
  symbol       text        NOT NULL,
  horizon      integer     NOT NULL CHECK (horizon IN (1, 5, 20)),
  kind         text        NOT NULL CHECK (kind IN ('direction', 'range')),
  model        text        NOT NULL,
  passed       boolean     NOT NULL,
  reason       text        NOT NULL,
  detail       jsonb       NOT NULL,
  -- Past outcomes in units of forecast volatility. The daily forecast turns
  -- these into its range, so it can run without repeating the whole history.
  calibration  double precision[]
);
CREATE INDEX idx_market_verdict ON market_verdict (symbol, horizon, kind, ran_at DESC);

CREATE TABLE market_link (
  symbol       text        NOT NULL,
  topic        text        NOT NULL,
  as_of        date        NOT NULL,
  profile      jsonb       NOT NULL,
  rolling      jsonb       NOT NULL,
  PRIMARY KEY (symbol, topic)
);

CREATE TABLE market_forecast (
  symbol          text        NOT NULL,
  horizon         integer     NOT NULL CHECK (horizon IN (1, 5, 20)),
  made_on         date        NOT NULL,
  made_at         timestamptz NOT NULL DEFAULT now(),
  close           double precision NOT NULL,
  p_up            double precision NOT NULL CHECK (p_up BETWEEN 0 AND 1),
  p_base          double precision NOT NULL CHECK (p_base BETWEEN 0 AND 1),
  lo              double precision NOT NULL,
  hi              double precision NOT NULL,
  direction_model text        NOT NULL,
  range_model     text        NOT NULL,
  drivers         jsonb       NOT NULL,
  PRIMARY KEY (symbol, horizon, made_on),
  CHECK (lo < hi)
);

CREATE FUNCTION market_forecast_is_final() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  RAISE EXCEPTION 'market_forecast rows are final: a forecast is never edited after it is made';
END $f$;
CREATE TRIGGER trg_market_forecast_final
  BEFORE UPDATE ON market_forecast FOR EACH ROW EXECUTE FUNCTION market_forecast_is_final();

INSERT INTO source (source_id, label, kind, access, base_url, terms_url,
                    stores_text, notes, enabled, measures)
VALUES
  ('gdelt_events', 'GDELT daily events (news tone)', 'REFERENCE', 'OPEN',
   'https://data.gdeltproject.org/events/', 'https://www.gdeltproject.org/about.html',
   false, 'One file a day. Reduced to a count and an average tone per topic on arrival; '
   'names and article addresses in the file are never written down. Tone is a word-list '
   'score of the press, not a survey of the public.', true, 'how the press is writing, as a word-list score, not what residents think'),
  ('market_prices', 'Daily market prices (Yahoo, Binance)', 'REFERENCE', 'OPEN',
   'https://finance.yahoo.com/', 'https://legal.yahoo.com/us/en/yahoo/terms/otos/index.html',
   false, 'JSE, rand and global closes from Yahoo''s unofficial chart feed; Bitcoin from '
   'Binance, as Wallee uses it. Fine for study and forecasting. Not licensed for resale: '
   'a paid product needs a licensed JSE feed.', true, 'what each market closed at')
ON CONFLICT (source_id) DO NOTHING;
