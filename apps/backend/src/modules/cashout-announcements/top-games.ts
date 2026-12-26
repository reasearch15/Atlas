import { createHmac } from "node:crypto";
import { Prisma, type PrismaClient, type LeaderboardTelegramOutbox, type LeaderboardBotIntegration } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { LeaderboardTelegramApiError, type LeaderboardTelegramClient } from "../leaderboard/telegram/leaderboard-telegram.client";

const HOUR = 3600000;
const JOB = "PUBLISH_TOP_GAMES_ANNOUNCEMENT";
const MAX_ATTEMPTS = 4;

export function topGamesKey(row: Scope, at: Date) {
  return "top-games:" + row.integrationId + ":" + row.channelId + ":" + at.toISOString();
}
const hours = z.number().int().min(3).max(72).multipleOf(3);
const game = z.object({
  id: z.string().regex(/^[a-z0-9_]{1,40}$/),
  name: z.string().min(1).max(60).regex(/^[\p{L}\p{N} .&'()-]+$/u)
}).strict();
const ranking = z.object({ hours, games: z.array(game) }).strict().refine(r =>
  !r.games.length || (r.games.length === 3 && new Set(r.games.map(g => g.id)).size === 3 &&
    new Set(r.games.map(g => g.name)).size === 3));
type Ranking = z.infer<typeof ranking>;
type Scope = { integrationId: string; channelId: string };

function destination(): Scope | null {
  const { PICASSO_ATLAS_INTEGRATION_ID: integrationId, PICASSO_ATLAS_CHANNEL_ID: channelId } = process.env;
  return integrationId && channelId ? { integrationId, channelId } : null;
}

export function formatTopGames(r: Ranking) {
  if (r.games.length !== 3) throw new Error("Incomplete ranking");
  const lines = r.games.map(({ name }, i) => ["🥇", "🥈", "🥉"][i] + " " + name.replaceAll("&", "&amp;"));
  return ["🔥 <b>Top 3 Games by Cash-out Activity</b> 🔥", ...lines,
    "Based on completed cash-outs over the past " + r.hours + " hours.\nHistorical cash-out activity does not indicate future winning odds."].join("\n\n");
}

export async function fetchRanking(at: Date, maxHours: number): Promise<Ranking> {
  const port = Number(process.env.PICASSO_RANKING_PORT);
  const secret = process.env.PICASSO_ATLAS_TOKEN;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !secret || secret.length < 32) throw new Error("Ranking unavailable");
  const url = new URL("http://127.0.0.1:" + port + "/internal/top-games");
  url.searchParams.set("at", String(at.getTime()));
  url.searchParams.set("hours", String(maxHours));
  const token = createHmac("sha256", secret).update("picasso:top-games:v1").digest("hex");
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(3000),
    headers: { Authorization: "Bearer " + token } });
  if (!response.ok) throw new Error("Ranking unavailable");
  const result = ranking.parse(await response.json());
  if (result.hours > maxHours || (!result.games.length && result.hours !== maxHours)) throw new Error("Invalid ranking window");
  return result;
}

// UTC duration slots, anchored at :15. Never replay older missed slots.
export function nextSlot(now: Date, interval: number) {
  const step = interval * HOUR;
  const offset = HOUR / 4;
  return new Date((Math.floor((now.getTime() - offset) / step) + 1) * step + offset);
}

export async function scheduleTopGames(db: PrismaClient, now: Date) {
  const scope = destination();
  if (!scope) return;
  await recoverInterrupted(db, now);
  const settings = await db.cashoutAnnouncementSettings.findUnique({ where: { integrationId_channelId: scope } });
  const due = settings?.topGamesNextRunAt;
  if (!settings?.topGamesEnabled || !due || due > now) return;
  const step = settings.topGamesIntervalHours * HOUR;
  const scheduledAt = new Date(due.getTime() + Math.floor((now.getTime() - due.getTime()) / step) * step);
  const expiresAt = new Date(scheduledAt.getTime() + step);
  return db.$transaction(async tx => {
    const claim = await tx.cashoutAnnouncementSettings.updateMany({
      where: { ...scope, topGamesEnabled: true, topGamesNextRunAt: due,
        topGamesIntervalHours: settings.topGamesIntervalHours, topGamesMaxLookbackHours: settings.topGamesMaxLookbackHours },
      data: { topGamesNextRunAt: expiresAt }
    });
    if (!claim.count) return;
    const bot = await tx.leaderboardBotIntegration.findFirst({ where: {
      id: scope.integrationId, channelId: scope.channelId, disconnectedAt: null, postingEnabled: true
    }, select: { workspaceId: true, ownerCoadminUserId: true } });
    const allowed = bot && process.env.PICASSO_PUBLICATION_APPROVED === "true";
    const publication = await tx.topGamePublication.create({ data: {
      ...scope, scheduledAt, expiresAt, maxHours: settings.topGamesMaxLookbackHours,
      ...(!allowed && { status: "cancelled", errorCode: "POSTING_DISABLED" })
    } });
    if (!bot || !allowed) return;
    const job = await tx.leaderboardTelegramOutbox.create({ data: {
      ...bot, botIntegrationId: scope.integrationId, jobType: JOB, payloadJson: { publicationId: publication.id },
      idempotencyKey: topGamesKey(scope, scheduledAt)
    } });
    return job.id;
  });
}

export async function sweepTopGames(app: FastifyInstance) {
  try {
    const job = await scheduleTopGames(app.prisma, new Date());
    if (job) await app.leaderboardTelegramOutbox.wake(job);
  } catch {
    app.log.warn("Top games maintenance failed. The next sweep will resume pending work.");
  }
}

type Result = "published" | "failed" | "unknown" | "cancelled" | "skipped" | "queued";
function publicationId(job: LeaderboardTelegramOutbox) {
  return (job.payloadJson as { publicationId: string }).publicationId;
}

// Fence stale workers by both dispatch attempt and status. No external I/O inside transactions.
async function finish(db: PrismaClient, job: LeaderboardTelegramOutbox, status: Result, errorCode: string | null,
  messageId?: string, delay = 0) {
  const now = new Date();
  const id = publicationId(job);
  await db.$transaction(async tx => {
    const claimed = await tx.leaderboardTelegramOutbox.updateMany({
      where: { id: job.id, status: "DISPATCHING", attemptCount: job.attemptCount,
        ...(errorCode === "INTERRUPTED" && { updatedAt: job.updatedAt }) },
      data: { lastErrorCode: errorCode,
        ...(status === "queued" ? { status: "RETRY_SCHEDULED", nextAttemptAt: new Date(now.getTime() + delay) } :
          status === "failed" || status === "unknown" ? { status: "FAILED", failedAt: now } :
          status === "cancelled" ? { status: "CANCELLED", cancelledAt: now } : { status: "SUCCEEDED", succeededAt: now }) }
    });
    if (!claimed.count) return;
    const row = await tx.topGamePublication.findUniqueOrThrow({ where: { id } });
    if (row.status === "cancelled") return;
    await tx.topGamePublication.update({ where: { id }, data: { status, errorCode,
      ...(messageId && { telegramMessageId: messageId, publishedAt: now }) } });
    if (messageId) await recordSuccess(tx, row, now);
  });
}

export async function recordSuccess(tx: Prisma.TransactionClient, row: Scope, time: Date) {
  await tx.cashoutAnnouncementSettings.updateMany({
    where: { integrationId: row.integrationId, channelId: row.channelId,
      OR: [{ topGamesLastPublishedAt: null }, { topGamesLastPublishedAt: { lt: time } }] },
    data: { topGamesLastPublishedAt: time }
  });
}

async function retry(db: PrismaClient, job: LeaderboardTelegramOutbox, code: string, seconds?: number) {
  const delay = Math.max(1, seconds ?? 2 ** job.attemptCount) * 1000;
  const exhausted = job.attemptCount >= MAX_ATTEMPTS || !Number.isFinite(delay) || delay >= 24 * HOUR;
  await finish(db, job, exhausted ? "failed" : "queued", code, undefined, delay);
}

async function recoverInterrupted(db: PrismaClient, now: Date) {
  const stale = await db.leaderboardTelegramOutbox.findMany({
    where: { jobType: JOB, status: "DISPATCHING", updatedAt: { lt: new Date(now.getTime() - 120000) } }, take: 10
  });
  for (const job of stale) {
    const row = await db.topGamePublication.findUnique({ where: { id: publicationId(job) } });
    if (row?.status === "sending") await finish(db, job, "unknown", "INTERRUPTED_SEND");
    else if (row?.status === "queued") await retry(db, job, "INTERRUPTED");
    else if (row) await finish(db, job, "cancelled", "CANCELLED");
  }
}

export function unavailableTopGames(db: PrismaClient, job: LeaderboardTelegramOutbox) {
  return finish(db, job, "failed", "INTEGRATION_UNAVAILABLE");
}

export async function dispatchTopGames(db: PrismaClient, job: LeaderboardTelegramOutbox, bot: LeaderboardBotIntegration,
  client: LeaderboardTelegramClient, token: string) {
  const id = publicationId(job);
  const row = await db.topGamePublication.findUniqueOrThrow({ where: { id } });
  const scope = destination();
  if (row.status !== "queued" || row.expiresAt <= new Date() || bot.id !== row.integrationId ||
      bot.channelId !== row.channelId || !bot.postingEnabled || scope?.integrationId !== bot.id ||
      scope.channelId !== row.channelId || process.env.PICASSO_PUBLICATION_APPROVED !== "true") {
    return finish(db, job, "cancelled", "EXPIRED_OR_DISABLED");
  }
  let result: Ranking;
  try {
    result = row.snapshot ? ranking.parse(row.snapshot) : await fetchRanking(row.scheduledAt, row.maxHours);
  } catch { return retry(db, job, "RANKING_UNAVAILABLE"); }
  if (!result.games.length) return finish(db, job, "skipped", "INSUFFICIENT_GAMES");
  if (!row.snapshot) {
    const saved = await db.$transaction(async tx => {
      const lease = await tx.leaderboardTelegramOutbox.updateMany({
        where: { id: job.id, status: "DISPATCHING", attemptCount: job.attemptCount },
        data: { updatedAt: new Date() }
      });
      if (!lease.count) return false;
      return (await tx.topGamePublication.updateMany({
        where: { id, status: "queued", snapshot: { equals: Prisma.DbNull } }, data: { snapshot: result }
      })).count === 1;
    });
    if (!saved) return finish(db, job, "cancelled", "CANCELLED");
  }
  try {
    const me = await client.getMe(token);
    const member = await client.getChatMember(token, row.channelId, me.id);
    if (member.status !== "creator" && !(member.status === "administrator" && member.canPostMessages)) {
      return finish(db, job, "failed", "POST_PERMISSION_DENIED");
    }
  } catch (error) {
    if (error instanceof LeaderboardTelegramApiError && error.permanent) return finish(db, job, "failed", "PERMISSION_CHECK_FAILED");
    return retry(db, job, "PERMISSION_CHECK_FAILED", error instanceof LeaderboardTelegramApiError ? error.retryAfterSeconds : undefined);
  }
  const html = formatTopGames(result);
  const claimed = await db.$transaction(async tx => {
    const lease = await tx.leaderboardTelegramOutbox.updateMany({ where: { id: job.id, status: "DISPATCHING", attemptCount: job.attemptCount },
      data: { updatedAt: new Date() } });
    if (!lease.count || !await tx.cashoutAnnouncementSettings.findFirst({ where: { ...scope, topGamesEnabled: true } }) ||
        !await tx.leaderboardBotIntegration.findFirst({ where: { id: bot.id, disconnectedAt: null, channelId: row.channelId, postingEnabled: true } })) return false;
    return (await tx.topGamePublication.updateMany({ where: { id, status: "queued", expiresAt: { gt: new Date() } },
      data: { status: "sending", errorCode: null } })).count === 1;
  });
  if (!claimed) return finish(db, job, "cancelled", "EXPIRED_OR_DISABLED");
  let messageId: string;
  try {
    messageId = String((await client.sendMessage(token, row.channelId, html, "HTML")).messageId);
    if (!/^[1-9]\d*$/.test(messageId)) throw new Error("Unconfirmed delivery");
  } catch (error) {
    if (error instanceof LeaderboardTelegramApiError && error.httpStatus === 429) return retry(db, job, "RATE_LIMIT", error.retryAfterSeconds);
    if (error instanceof LeaderboardTelegramApiError && error.httpStatus >= 400 && error.httpStatus < 500)
      return finish(db, job, "failed", "TELEGRAM_REJECTED");
    return finish(db, job, "unknown", "CHECK_CHANNEL");
  }
  return finish(db, job, "published", null, messageId);
}
