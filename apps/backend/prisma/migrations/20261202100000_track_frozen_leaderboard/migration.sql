ALTER TYPE "LeaderboardTelegramArtifactType" ADD VALUE IF NOT EXISTS 'FROZEN_LEADERBOARD';

CREATE INDEX "leaderboard_telegram_artifacts_chat_id_message_id_idx"
ON "leaderboard_telegram_artifacts"("chat_id", "message_id");
