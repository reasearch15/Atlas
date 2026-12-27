import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { fetchRanking, formatTopGames, nextSlot, recordSuccess, topGamesKey } from "./top-games";

const actor = z.string().trim().min(1).max(120);
const maxHours = z.number().int().min(3).max(72).multipleOf(3);
const uuid = z.string().uuid();

// Registered within the existing authenticated Picasso plugin, never as a public route.
export function registerTopGames(app: FastifyInstance, integration: () => Promise<{ id: string; channelId: string } | null>) {
  const db = app.prisma;
  const scope = async () => {
    const bot = await integration();
    return bot && { integrationId: bot.id, channelId: bot.channelId };
  };
  app.get("/top-games", async (req, reply) => {
    const input = z.object({ cursor: uuid.optional() }).strict().safeParse(req.query);
    if (!input.success) return reply.code(400).send();
    const key = await scope();
    if (!key) return reply.code(503).send();
    const cursor = input.data.cursor;
    const before = cursor && await db.topGamePublication.findFirst({ where: { ...key, id: cursor } });
    if (cursor && !before) return reply.code(404).send();
    const [settings, rows] = await Promise.all([
      db.cashoutAnnouncementSettings.findUnique({ where: { integrationId_channelId: key } }),
      db.topGamePublication.findMany({ where: { ...key, ...(before && { scheduledAt: { lt: before.scheduledAt } }) },
        orderBy: { scheduledAt: "desc" }, take: 6,
        select: { id: true, scheduledAt: true, status: true, errorCode: true, snapshot: true, maxHours: true } })
    ]);
    return { enabled: settings?.topGamesEnabled ?? false, intervalHours: settings?.topGamesIntervalHours ?? 6,
      maxHours: settings?.topGamesMaxLookbackHours ?? 72, lastPublished: settings?.topGamesLastPublishedAt ?? null,
      nextRun: settings?.topGamesNextRunAt ?? null, rows: rows.slice(0, 5), nextCursor: rows.length > 5 ? rows[4]!.id : null };
  });

  app.post("/top-games/preview", async (req, reply) => {
    const input = z.object({ maxHours }).strict().safeParse(req.body);
    if (!input.success) return reply.code(400).send();
    try {
      const key = await scope();
      if (!key) return reply.code(503).send();
      const result = await fetchRanking(db, key, new Date(), input.data.maxHours);
      return { html: result.games.length ? formatTopGames(result) : null };
    } catch { return reply.code(503).send({ error: "Ranking unavailable" }); }
  });

  app.post("/top-games/settings", async (req, reply) => {
    const input = z.object({ actor, enabled: z.boolean(), intervalHours: z.number().int().min(1).max(24), maxHours }).strict().safeParse(req.body);
    if (!input.success) return reply.code(400).send();
    const key = await scope();
    if (!key) return reply.code(503).send();
    const { enabled, intervalHours, maxHours: limit, actor: staff } = input.data;
    if (enabled && (process.env.PICASSO_PUBLICATION_APPROVED !== "true" || !process.env.PICASSO_RANKING_PORT)) {
      return reply.code(409).send({ error: "Publishing or ranking access unavailable" });
    }
    await db.$transaction(async tx => {
      const where = { integrationId_channelId: key };
      const previous = await tx.cashoutAnnouncementSettings.upsert({ where, create: key, update: { channelId: key.channelId } });
      const next = previous.topGamesEnabled && previous.topGamesIntervalHours === intervalHours && previous.topGamesNextRunAt
        ? previous.topGamesNextRunAt : nextSlot(new Date(), intervalHours);
      await tx.cashoutAnnouncementSettings.update({ where, data: { topGamesEnabled: enabled,
        topGamesIntervalHours: intervalHours, topGamesMaxLookbackHours: limit, topGamesNextRunAt: enabled ? next : null } });
      if (!enabled) await tx.topGamePublication.updateMany({ where: { ...key, status: "queued" },
        data: { status: "cancelled", errorCode: "DISABLED" } });
      await tx.cashoutAnnouncementAudit.create({ data: { integrationId: key.integrationId, actor: staff,
        action: "top_games_settings", detail: { enabled, intervalHours, maxHours: limit } } });
    });
    return { ok: true };
  });

  app.post("/top-games/reconcile", async (req, reply) => {
    const input = z.object({ id: uuid, actor, messageId: z.string().regex(/^[1-9]\d{0,18}$/).nullable() }).strict().safeParse(req.body);
    if (!input.success) return reply.code(400).send();
    const key = await scope();
    if (!key) return reply.code(503).send();
    const { id, actor: staff, messageId } = input.data;
    const changed = await db.$transaction(async tx => {
      const row = await tx.topGamePublication.findFirst({ where: { ...key, id, status: "unknown" } });
      if (!row) return false;
      const result = await tx.topGamePublication.updateMany({ where: { ...key, id, status: "unknown" },
        data: { status: messageId ? "published" : "failed", telegramMessageId: messageId,
          publishedAt: messageId ? row.scheduledAt : null, errorCode: messageId ? null : "CONFIRMED_ABSENT" } });
      if (!result.count) return false;
      await tx.leaderboardTelegramOutbox.updateMany({
        where: { idempotencyKey: topGamesKey(key, row.scheduledAt), status: "FAILED" },
        data: messageId
          ? { status: "SUCCEEDED", succeededAt: new Date(), lastErrorCode: null, failedAt: null }
          : { lastErrorCode: "CONFIRMED_ABSENT" }
      });
      // No Telegram timestamp accompanies manual confirmation. Use the original slot,
      // so resolving an older incident never replaces a more recent delivery.
      if (messageId) await recordSuccess(tx, key, row.scheduledAt);
      await tx.cashoutAnnouncementAudit.create({ data: { integrationId: key.integrationId, actor: staff,
        action: "top_games_reconcile", detail: { id, messageId } } });
      return true;
    });
    if (!changed) return reply.code(409).send();
    return { ok: true };
  });
}
