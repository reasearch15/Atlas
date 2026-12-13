ALTER TYPE "LeaderboardTelegramJobType" ADD VALUE IF NOT EXISTS 'PUBLISH_CASHOUT_ANNOUNCEMENT';
ALTER TABLE leaderboard_bot_integrations ADD COLUMN engagement_content_mode TEXT
  CHECK (engagement_content_mode IN ('POLL', 'THOUGHT'));

CREATE TABLE cashout_announcements (
  id UUID PRIMARY KEY,
  integration_id UUID NOT NULL,
  workspace_id UUID NOT NULL,
  owner_coadmin_user_id UUID NOT NULL,
  channel_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('automatic', 'manual')),
  payout_key TEXT,
  event_id UUID NOT NULL,
  input_hash TEXT NOT NULL,
  reference TEXT NOT NULL,
  game_id TEXT NOT NULL,
  game_name TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  actor TEXT NOT NULL,
  verifier TEXT,
  verification_reference TEXT,
  template_version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,
  operation TEXT NOT NULL DEFAULT 'send',
  revision INTEGER NOT NULL DEFAULT 1,
  telegram_message_id TEXT,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  published_at TIMESTAMP(3)
);
CREATE UNIQUE INDEX cashout_announcements_integration_id_event_id_key ON cashout_announcements(integration_id, event_id);
CREATE UNIQUE INDEX cashout_announcements_integration_id_channel_id_payout_key_key ON cashout_announcements(integration_id, channel_id, payout_key);
CREATE INDEX cashout_announcements_integration_id_channel_id_created_at_idx ON cashout_announcements(integration_id, channel_id, created_at);

CREATE TABLE cashout_announcement_settings (
  integration_id UUID NOT NULL,
  channel_id TEXT NOT NULL,
  automatic BOOLEAN NOT NULL DEFAULT FALSE,
  automatic_since TIMESTAMP(3),
  manual BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (integration_id, channel_id)
);
CREATE TABLE cashout_announcement_audit (
  id UUID PRIMARY KEY,
  integration_id UUID NOT NULL,
  announcement_id UUID,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  detail JSONB NOT NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX cashout_announcement_audit_integration_id_announcement_id_created_at_idx
  ON cashout_announcement_audit(integration_id, announcement_id, created_at);
