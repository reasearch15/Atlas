-- Additive daily thoughts. Existing poll, vote, ledger, and draw tables are unchanged.

ALTER TYPE "LeaderboardTelegramJobType" ADD VALUE IF NOT EXISTS 'POST_ENGAGEMENT_THOUGHT';

DO $$ BEGIN
  CREATE TYPE "EngagementThoughtPostStatus" AS ENUM (
    'SCHEDULED',
    'POSTING',
    'POSTED',
    'SKIPPED',
    'FAILED'
  );
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "engagement_polls"
  ADD COLUMN IF NOT EXISTS "header_channel_deleted_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "poll_channel_deleted_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "cleanup_last_error" VARCHAR(500);

CREATE TABLE IF NOT EXISTS "engagement_thoughts" (
  "id" UUID NOT NULL,
  "external_id" VARCHAR(32) NOT NULL,
  "category" VARCHAR(80) NOT NULL,
  "text" VARCHAR(4000) NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "engagement_thoughts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "engagement_thoughts_external_id_key"
  ON "engagement_thoughts"("external_id");

CREATE INDEX IF NOT EXISTS "engagement_thoughts_active_category_idx"
  ON "engagement_thoughts"("active", "category");

CREATE TABLE IF NOT EXISTS "engagement_thought_cycles" (
  "id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "owner_coadmin_user_id" UUID NOT NULL,
  "cycle_number" INTEGER NOT NULL,
  "shuffled_at" TIMESTAMP(3) NOT NULL,
  "exhausted_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "engagement_thought_cycles_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "engagement_thought_cycles_owner_coadmin_user_id_cycle_number_key"
  ON "engagement_thought_cycles"("owner_coadmin_user_id", "cycle_number");

CREATE INDEX IF NOT EXISTS "engagement_thought_cycles_owner_coadmin_user_id_exhausted_at_idx"
  ON "engagement_thought_cycles"("owner_coadmin_user_id", "exhausted_at");

CREATE TABLE IF NOT EXISTS "engagement_thought_cycle_items" (
  "id" UUID NOT NULL,
  "cycle_id" UUID NOT NULL,
  "thought_id" UUID NOT NULL,
  "draw_order" INTEGER NOT NULL,
  "used_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "engagement_thought_cycle_items_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "engagement_thought_cycle_items_cycle_id_thought_id_key"
  ON "engagement_thought_cycle_items"("cycle_id", "thought_id");

CREATE UNIQUE INDEX IF NOT EXISTS "engagement_thought_cycle_items_cycle_id_draw_order_key"
  ON "engagement_thought_cycle_items"("cycle_id", "draw_order");

CREATE INDEX IF NOT EXISTS "engagement_thought_cycle_items_cycle_id_used_at_draw_order_idx"
  ON "engagement_thought_cycle_items"("cycle_id", "used_at", "draw_order");

CREATE TABLE IF NOT EXISTS "engagement_thought_posts" (
  "id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "owner_coadmin_user_id" UUID NOT NULL,
  "bot_integration_id" UUID NOT NULL,
  "slot_key" VARCHAR(32) NOT NULL,
  "opens_at" TIMESTAMP(3) NOT NULL,
  "chicago_date" VARCHAR(10) NOT NULL,
  "status" "EngagementThoughtPostStatus" NOT NULL DEFAULT 'SCHEDULED',
  "thought_id" UUID,
  "cycle_id" UUID,
  "thought_text" VARCHAR(4000),
  "category" VARCHAR(80),
  "channel_id" VARCHAR(64),
  "telegram_message_id" VARCHAR(64),
  "posted_at" TIMESTAMP(3),
  "telegram_deleted_at" TIMESTAMP(3),
  "delete_error" VARCHAR(500),
  "last_error" VARCHAR(500),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "engagement_thought_posts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "engagement_thought_posts_owner_coadmin_user_id_slot_key_key"
  ON "engagement_thought_posts"("owner_coadmin_user_id", "slot_key");

CREATE INDEX IF NOT EXISTS "engagement_thought_posts_owner_coadmin_user_id_status_opens_at_idx"
  ON "engagement_thought_posts"("owner_coadmin_user_id", "status", "opens_at");

CREATE INDEX IF NOT EXISTS "engagement_thought_posts_bot_integration_id_status_idx"
  ON "engagement_thought_posts"("bot_integration_id", "status");

CREATE INDEX IF NOT EXISTS "engagement_thought_posts_owner_coadmin_user_id_chicago_date_idx"
  ON "engagement_thought_posts"("owner_coadmin_user_id", "chicago_date");

DO $$ BEGIN
  ALTER TABLE "engagement_thought_cycles"
    ADD CONSTRAINT "engagement_thought_cycles_workspace_id_fkey"
    FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "engagement_thought_cycles"
    ADD CONSTRAINT "engagement_thought_cycles_owner_coadmin_user_id_fkey"
    FOREIGN KEY ("owner_coadmin_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "engagement_thought_cycle_items"
    ADD CONSTRAINT "engagement_thought_cycle_items_cycle_id_fkey"
    FOREIGN KEY ("cycle_id") REFERENCES "engagement_thought_cycles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "engagement_thought_cycle_items"
    ADD CONSTRAINT "engagement_thought_cycle_items_thought_id_fkey"
    FOREIGN KEY ("thought_id") REFERENCES "engagement_thoughts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "engagement_thought_posts"
    ADD CONSTRAINT "engagement_thought_posts_workspace_id_fkey"
    FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "engagement_thought_posts"
    ADD CONSTRAINT "engagement_thought_posts_owner_coadmin_user_id_fkey"
    FOREIGN KEY ("owner_coadmin_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "engagement_thought_posts"
    ADD CONSTRAINT "engagement_thought_posts_bot_integration_id_fkey"
    FOREIGN KEY ("bot_integration_id") REFERENCES "leaderboard_bot_integrations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "engagement_thought_posts"
    ADD CONSTRAINT "engagement_thought_posts_thought_id_fkey"
    FOREIGN KEY ("thought_id") REFERENCES "engagement_thoughts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "engagement_thought_posts"
    ADD CONSTRAINT "engagement_thought_posts_cycle_id_fkey"
    FOREIGN KEY ("cycle_id") REFERENCES "engagement_thought_cycles"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
