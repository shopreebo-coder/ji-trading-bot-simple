-- AI Core requires an independently verified account NAV at UTC day start.
-- Additive and idempotent: never derives or seeds equity from a current snapshot.
CREATE TABLE IF NOT EXISTS ai_core_verified_day_start_baselines (
  account_id TEXT NOT NULL,
  utc_day TEXT NOT NULL,
  equity DOUBLE PRECISION NOT NULL CHECK (equity > 0),
  observed_at TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('practice', 'live')),
  source TEXT NOT NULL CHECK (source IN ('oanda_account_statement', 'oanda_midnight_snapshot')),
  evidence_ref TEXT NOT NULL CHECK (length(evidence_ref) BETWEEN 3 AND 300),
  PRIMARY KEY (account_id, utc_day, environment)
);

CREATE INDEX IF NOT EXISTS idx_ai_core_verified_day_start_baselines_day
  ON ai_core_verified_day_start_baselines (utc_day, environment);

-- Upgrade safety for an earlier pre-release table created without provenance.
-- Rows without these values remain unusable until an operator imports evidence.
ALTER TABLE ai_core_verified_day_start_baselines
  ADD COLUMN IF NOT EXISTS source TEXT;
ALTER TABLE ai_core_verified_day_start_baselines
  ADD COLUMN IF NOT EXISTS evidence_ref TEXT;
