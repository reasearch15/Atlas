-- Keep the existing reward amounts and spin rules for all other claim sources.
-- Leaderboard Freeplay uses one $15 claim per draw and has no wheel spin.
ALTER TABLE "freeplay_claims"
  DROP CONSTRAINT "freeplay_claims_positive_reward_check",
  DROP CONSTRAINT "freeplay_claims_source_spin_check",
  ADD CONSTRAINT "freeplay_claims_positive_reward_check" CHECK (
    ("source" = 'LEADERBOARD_RANDOM' AND "reward_amount_cents" = 1500)
    OR ("source" <> 'LEADERBOARD_RANDOM' AND "reward_amount_cents" IN (100, 200, 300, 500))
  ),
  ADD CONSTRAINT "freeplay_claims_source_spin_check" CHECK (
    ("source" = 'WHEEL' AND "spin_id" IS NOT NULL)
    OR ("source" = 'ENGAGEMENT_DAILY' AND "spin_id" IS NULL)
    OR ("source" = 'LEADERBOARD_RANDOM' AND "spin_id" IS NULL AND "idempotency_key" IS NOT NULL)
  );
