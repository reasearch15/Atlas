import { randomUUID, createHmac } from "node:crypto";
import Fastify from "fastify";
import { afterEach, it, expect, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { encryptSecret } from "@atlas/shared/session-encryption";
import { LeaderboardTelegramOutboxService } from "../leaderboard/telegram/leaderboard-telegram.outbox";
import { LeaderboardTelegramProcessor } from "../leaderboard/telegram/leaderboard-telegram.processor";
import { LeaderboardTelegramApiError, type LeaderboardTelegramClient } from "../leaderboard/telegram/leaderboard-telegram.client";
import { cashoutAnnouncementRoutes } from "./cashout-announcement.routes";
import { nextSlot, formatTopGames, fetchRanking, scheduleTopGames } from "./top-games";

const ranking = { hours: 12, games: ["Juwa2", "Ultra Thunder", "Fire Kirin"].map((name, i) => ({ id: "g" + i, name })) };
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("anchors elapsed slots at :15 UTC across the Chicago clock change", () => {
  expect(nextSlot(new Date("2026-11-01T06:15Z"), 6).toISOString()).toBe("2026-11-01T12:15:00.000Z");
  expect(nextSlot(new Date("2026-11-01T06:14Z"), 6).toISOString()).toBe("2026-11-01T06:15:00.000Z");
});
it("limits announcements to the names, actual window and factual disclaimer", () => {
  expect(formatTopGames(ranking)).toBe("🔥 <b>Top 3 Games by Cash-out Activity</b> 🔥\n\n🥇 Juwa2\n\n🥈 Ultra Thunder\n\n🥉 Fire Kirin\n\nBased on completed cash-outs over the past 12 hours.\nHistorical cash-out activity does not indicate future winning odds.");
});
it("authenticates loopback only, rejects invalid snapshots and forbids redirects", async () => {
  const key = randomUUID();
  vi.stubEnv("PICASSO_ATLAS_TOKEN", key);
  vi.stubEnv("PICASSO_RANKING_PORT", "3191");
  const fake = vi.fn().mockResolvedValueOnce(Response.json(ranking));
  vi.stubGlobal("fetch", fake);
  expect(await fetchRanking(new Date(0), 72)).toEqual(ranking);
  const [url, options] = fake.mock.calls[0]!;
  expect(url.href).toBe("http://127.0.0.1:3191/internal/top-games?at=0&hours=72");
  expect(options.redirect).toBe("error");
  expect(options.headers.Authorization).toBe("Bearer " + createHmac("sha256", key).update("picasso:top-games:v1").digest("hex"));
  for (const bad of [{ ...ranking, hours: 75 }, { ...ranking, amount: 42 }, { ...ranking, games: Array(3).fill(ranking.games[0]) }]) {
    fake.mockResolvedValueOnce(Response.json(bad));
    await expect(fetchRanking(new Date(), 72)).rejects.toThrow();
  }
});

// The cash-out regression suite sweeps every bot in its database. Keep fixtures separate.
it.runIf(Boolean(process.env.TOP_GAMES_INTEGRATION_TEST_DATABASE))("claims slots once, freezes retries, recovers crashes and reconciles uncertain delivery", async () => {
  const db = new PrismaClient({ datasourceUrl: process.env.TOP_GAMES_INTEGRATION_TEST_DATABASE });
  const app = Fastify();
  const workspace = await db.workspace.create({ data: { name: "Top Games QA", slug: randomUUID() } });
  const user = await db.user.create({ data: { workspaceId: workspace.id, name: "Test", passwordHash: "fixture", role: "COADMIN" } });
  const key = "a".repeat(64);
  const bot = await db.leaderboardBotIntegration.create({ data: { workspaceId: workspace.id, ownerCoadminUserId: user.id,
    channelId: "-1009", encryptedBotToken: encryptSecret("test", key), postingEnabled: true } });
  const scope = { integrationId: bot.id, channelId: "-1009" };
  const where = { integrationId_channelId: scope };
  const secret = randomUUID();
  vi.stubEnv("PICASSO_ATLAS_TOKEN", secret);
  vi.stubEnv("PICASSO_RANKING_PORT", "3191");
  vi.stubEnv("PICASSO_ATLAS_INTEGRATION_ID", bot.id);
  vi.stubEnv("PICASSO_ATLAS_CHANNEL_ID", scope.channelId);
  vi.stubEnv("PICASSO_PUBLICATION_APPROVED", "true");
  const headers = { authorization: "Bearer " + secret };
  const post = (url: string, payload: object) => app.inject({ method: "POST", url: "/top-games/" + url, headers, payload });
  const settings = { enabled: true, intervalHours: 6, maxHours: 72, actor: "test" };
  const fake = vi.fn(async () => Response.json(ranking));
  vi.stubGlobal("fetch", fake);
  const send = vi.fn(async () => ({ messageId: 7 }));
  const client = { getMe: async () => ({ id: 1 }), getChatMember: async () => ({ status: "creator" }),
    sendMessage: send } as unknown as LeaderboardTelegramClient;
  const outbox = new LeaderboardTelegramOutboxService(db, async () => {});
  const worker = () => new LeaderboardTelegramProcessor({ prisma: db, outbox, client, encryptionKey: key });
  const publication = async (jobId: string) => {
    const job = await db.leaderboardTelegramOutbox.findUniqueOrThrow({ where: { id: jobId } });
    return db.topGamePublication.findUniqueOrThrow({ where: { id: (job.payloadJson as { publicationId: string }).publicationId } });
  };
  let n = 30;
  const queue = async () => {
    const now = new Date();
    const due = new Date(now.getTime() - (n-- * 60000) - 12 * 3600000);
    await db.cashoutAnnouncementSettings.update({ where, data: { topGamesNextRunAt: due } });
    const ids = (await Promise.all([scheduleTopGames(db, now), scheduleTopGames(db, now)])).filter(Boolean);
    expect(ids).toHaveLength(1);
    expect((await publication(ids[0]!)).scheduledAt.getTime()).toBe(due.getTime() + 12 * 3600000);
    return ids[0]!;
  };
  try {
    app.decorate("prisma", db);
    await app.register(cashoutAnnouncementRoutes);
    expect((await app.inject("/top-games")).statusCode).toBe(403);
    expect((await app.inject({ url: "/top-games", headers })).json().enabled).toBe(false);
    expect((await post("settings", { ...settings, maxHours: 5 })).statusCode).toBe(400);
    expect((await post("preview", { maxHours: 72 })).json().html).toBe(formatTopGames(ranking));
    expect(await db.topGamePublication.count({ where: scope })).toBe(0);
    expect((await post("settings", settings)).statusCode).toBe(200);
    expect(await scheduleTopGames(db, new Date())).toBeUndefined();
    const first = await queue();
    await Promise.all([worker().processJob(first), worker().processJob(first)]);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await publication(first)).status).toBe("published");
    expect((await db.cashoutAnnouncementSettings.findUniqueOrThrow({ where })).topGamesLastPublishedAt).toBeTruthy();
    const second = await queue();
    send.mockRejectedValueOnce(new LeaderboardTelegramApiError({ httpStatus: 429, description: "slow", retryAfterSeconds: 90, permanent: false }));
    await worker().processJob(second);
    const reads = fake.mock.calls.length;
    await worker().processJob(second);
    expect(send).toHaveBeenCalledTimes(2);
    await db.leaderboardTelegramOutbox.update({ where: { id: second }, data: { nextAttemptAt: new Date(0) } });
    await worker().processJob(second);
    expect(fake.mock.calls.length).toBe(reads);
    expect(send).toHaveBeenCalledTimes(3);
    const third = await queue();
    send.mockRejectedValueOnce(new Error("connection lost"));
    await worker().processJob(third);
    await worker().processJob(third);
    const unknown = await publication(third);
    expect(unknown.status).toBe("unknown");
    expect(send).toHaveBeenCalledTimes(4);
    const reconcile = { id: unknown.id, messageId: "111", actor: "test" };
    expect((await post("reconcile", reconcile)).statusCode).toBe(200);
    expect((await post("reconcile", reconcile)).statusCode).toBe(409);
    expect((await publication(third)).status).toBe("published");
    expect((await db.leaderboardTelegramOutbox.findUniqueOrThrow({ where: { id: third } })).status).toBe("SUCCEEDED");
    for (const sending of [true, false]) {
      const id = await queue();
      await db.leaderboardTelegramOutbox.update({ where: { id }, data: { status: "DISPATCHING", updatedAt: new Date(0) } });
      if (sending) await db.topGamePublication.update({ where: { id: (await publication(id)).id }, data: { status: "sending" } });
      await outbox.resumePending();
      await scheduleTopGames(db, new Date());
      expect((await publication(id)).status).toBe(sending ? "unknown" : "queued");
      expect((await db.leaderboardTelegramOutbox.findUniqueOrThrow({ where: { id } })).status).toBe(sending ? "FAILED" : "RETRY_SCHEDULED");
    }
    const skip = await queue();
    fake.mockResolvedValueOnce(Response.json({ hours: 72, games: [] }));
    await worker().processJob(skip);
    expect((await publication(skip)).status).toBe("skipped");
    const bounded = await queue();
    for (let i = 0; i < 4; i++) {
      fake.mockRejectedValueOnce(new Error("offline"));
      await db.leaderboardTelegramOutbox.update({ where: { id: bounded }, data: { nextAttemptAt: new Date(0) } });
      await worker().processJob(bounded);
    }
    expect((await publication(bounded)).status).toBe("failed");
    const denied = await queue();
    const permission = client.getChatMember;
    client.getChatMember = vi.fn(async () => ({ status: "member" as const })) as unknown as typeof permission;
    await worker().processJob(denied);
    expect((await publication(denied)).errorCode).toBe("POST_PERMISSION_DENIED");
    client.getChatMember = permission;
    const expired = await queue();
    await db.topGamePublication.update({ where: { id: (await publication(expired)).id }, data: { expiresAt: new Date(0) } });
    await worker().processJob(expired);
    expect((await publication(expired)).status).toBe("cancelled");
    const cancel = await queue();
    expect((await post("settings", { ...settings, enabled: false })).statusCode).toBe(200);
    await worker().processJob(cancel);
    expect((await publication(cancel)).status).toBe("cancelled");
    expect(send).toHaveBeenCalledTimes(4);
    const page = (await app.inject({ url: "/top-games", headers })).json();
    expect(page.rows).toHaveLength(5);
    const older = (await app.inject({ url: "/top-games?cursor=" + page.nextCursor, headers })).json();
    expect(older.rows).toHaveLength(5);
    expect(older.nextCursor).toBeNull();
  } finally {
    await app.close();
    await db.leaderboardTelegramOutbox.deleteMany({ where: { workspaceId: workspace.id } });
    await db.topGamePublication.deleteMany({ where: scope });
    await db.cashoutAnnouncementAudit.deleteMany({ where: { integrationId: bot.id } });
    await db.cashoutAnnouncementSettings.deleteMany({ where: scope });
    await db.leaderboardBotIntegration.delete({ where: { id: bot.id } });
    await db.user.delete({ where: { id: user.id } });
    await db.workspace.delete({ where: { id: workspace.id } });
    await db.$disconnect();
  }
}, 30000);
