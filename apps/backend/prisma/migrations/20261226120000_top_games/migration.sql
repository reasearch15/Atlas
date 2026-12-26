ALTER TYPE "LeaderboardTelegramJobType" ADD VALUE 'PUBLISH_TOP_GAMES_ANNOUNCEMENT';
ALTER TABLE cashout_announcement_settings
  ADD COLUMN top_games_enabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN top_games_interval_hours INTEGER NOT NULL DEFAULT 6 CHECK (top_games_interval_hours BETWEEN 1 AND 24),
  ADD COLUMN top_games_max_lookback_hours INTEGER NOT NULL DEFAULT 72 CHECK (top_games_max_lookback_hours BETWEEN 3 AND 72 AND top_games_max_lookback_hours % 3 = 0),
  ADD COLUMN top_games_next_run_at TIMESTAMP(3),
  ADD COLUMN top_games_last_published_at TIMESTAMP(3);

CREATE TABLE top_game_publications (
  id UUID PRIMARY KEY,
  integration_id UUID NOT NULL,
  channel_id TEXT NOT NULL,
  scheduled_at TIMESTAMP(3) NOT NULL,
  expires_at TIMESTAMP(3) NOT NULL,
  max_hours INTEGER NOT NULL,
  snapshot JSONB,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sending','published','skipped','failed','unknown','cancelled')),
  error_code TEXT,
  published_at TIMESTAMP(3),
  telegram_message_id TEXT,
  UNIQUE (integration_id, channel_id, scheduled_at)
);
