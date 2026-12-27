import { randomUUID, createHmac } from "node:crypto";
import Fastify from "fastify";
import { afterEach, it, expect, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { encryptSecret } from "@atlas/shared/session-encryption";
import { LeaderboardTelegramOutboxService } from "../leaderboard/telegram/leaderboard-telegram.outbox";
import { LeaderboardTelegramProcessor } from "../leaderboard/telegram/leaderboard-telegram.processor";
import { LeaderboardTelegramApiError, type LeaderboardTelegramClient } from "../leaderboard/telegram/leaderboard-telegram.client";
import { cashoutAnnouncementRoutes } from "./cashout-announcement.routes";
import { nextSlot, formatTopGames, fetchGameCatalog, fetchRanking, rankAnnouncements, scheduleTopGames } from "./top-games";

const names = new Map(Object.entries({
  juwa: "Juwa", juwa2: "Juwa2", ultra_panda: "Ultra Thunder", vb_link: "Dragon Fury",
  fire_kirin: "Fire Kirin", game_vault: "Game Vault", mafia: "Mafia", milky_way: "Milky Way"
}));
const catalog = { games: Array.from(names, ([id, name]) => ({ id, name })) };
const ranking = { hours: 12, games: ["juwa2", "ultra_panda", "fire_kirin"].map(id => ({ id, name: names.get(id)! })) };
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("anchors elapsed slots at :15 UTC across the Chicago clock change", () => {
  expect(nextSlot(new Date("2026-11-01T06:15Z"), 6).toISOString()).toBe("2026-11-01T12:15:00.000Z");
  expect(nextSlot(new Date("2026-11-01T06:14Z"), 6).toISOString()).toBe("2026-11-01T06:15:00.000Z");
});
it("limits announcements to the names, actual window and factual disclaimer", () => {
  expect(formatTopGames(ranking)).toBe("🔥 <b>Top 3 Games by Cash-out Announcement Activity</b> 🔥\n\n🥇 Juwa2\n\n🥈 Ultra Thunder\n\n🥉 Fire Kirin\n\nBased on cash-out announcements published over the past 12 hours, including owner-confirmed manual announcements.\nHistorical cash-out activity does not indicate future winning odds.");
});
it("authenticates loopback only, rejects invalid snapshots and forbids redirects", async () => {
  const key = randomUUID();
  vi.stubEnv("PICASSO_ATLAS_TOKEN", key);
  vi.stubEnv("PICASSO_RANKING_PORT", "3191");
  const fake = vi.fn().mockResolvedValueOnce(Response.json(catalog));
  vi.stubGlobal("fetch", fake);
  expect(await fetchGameCatalog()).toEqual(names);
  const [url, options] = fake.mock.calls[0]!;
  expect(url.href).toBe("http://127.0.0.1:3191/internal/top-games?view=catalog");
  expect(options.redirect).toBe("error");
  expect(options.headers.Authorization).toBe("Bearer " + createHmac("sha256", key).update("picasso:top-games:v1").digest("hex"));
  for (const bad of [ranking, { games: [] }, { games: Array(3).fill(ranking.games[0]) }, { games: [{ id: "fake", name: "<b>" }] }]) {
    fake.mockResolvedValueOnce(Response.json(bad));
    await expect(fetchGameCatalog()).rejects.toThrow();
  }
});

const cutoff = new Date("2026-12-27T06:15:00Z");
function entry(gameId: string, ageHours: number, messageId: string) {
  return { gameId, publishedAt: new Date(+cutoff - ageHours * 3600000), messageId,
    payoutKey: null as string | null, reference: "manual:" + messageId };
}
it("keeps exact lower boundaries, excludes future, cutoff, unknown and expired rows and stops at 72h", () => {
  const rows = [entry("juwa", 0, "1"), entry("juwa", -1, "2"), entry("unknown", 1, "3"),
    entry("juwa", 72.01, "4"), entry("juwa2", 3, "5"), entry("ultra_panda", 3, "6"), entry("vb_link", 72, "7")];
  expect(rankAnnouncements(rows, names, cutoff, 69)).toEqual({ hours: 69, games: [] });
  const result = rankAnnouncements(rows, names, cutoff, 72);
  expect(result.hours).toBe(72);
  expect(result.games.map(g => g.name)).toEqual(["Juwa2", "Ultra Thunder", "Dragon Fury"]);
});
it("keeps independent announcements, counts frequency first and breaks exact ties by ID", () => {
  const rows = [entry("juwa2", 1, "1"), entry("juwa", 1, "2"), entry("mafia", 3, "3"),
    entry("mafia", 2, "4"), entry("vb_link", 1, "5")];
  const result = rankAnnouncements(rows, names, cutoff, 72);
  expect(result.hours).toBe(3);
  expect(result.games.map(g => g.name)).toEqual(["Mafia", "Juwa", "Juwa2"]);
});
it("deduplicates Telegram messages and linked reposts before deciding the window", () => {
  const auto = { ...entry("juwa", 5, "1"), reference: "picasso:out-71", payoutKey: "picasso:out-71" };
  const rows = [auto, entry("mafia", 1, "2"), entry("juwa2", 2, "3"), entry("game_vault", 1, "2"),
    { ...entry("juwa", 1, "4"), reference: auto.reference }];
  const result = rankAnnouncements(rows, names, cutoff, 72);
  expect(result.hours).toBe(6);
  expect(result.games.map(g => g.id)).toEqual(["mafia", "juwa2", "juwa"]);
  rows.push(entry("juwa", 1, "5"));
  expect(rankAnnouncements(rows, names, cutoff, 72).hours).toBe(3);
});

// The cash-out regression suite sweeps every bot in its database. Keep fixtures separate.
it.runIf(Boolean(process.env.TOP_GAMES_INTEGRATION_TEST_DATABASE))("replays the Dec 27 slot and filters unpublished, unconfirmed and cross-channel records", async () => {
  const db = new PrismaClient({ datasourceUrl: process.env.TOP_GAMES_INTEGRATION_TEST_DATABASE });
  const scope = { integrationId: randomUUID(), channelId: "-1007" };
  vi.stubEnv("PICASSO_ATLAS_TOKEN", randomUUID());
  vi.stubEnv("PICASSO_RANKING_PORT", "3191");
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(catalog)));
  let n = 0;
  const add = async (gameId: string, stamp: string, source: "manual" | "automatic", status = "published", confirmed = true) => {
    const eventId = randomUUID();
    const reference = source === "manual" ? "manual:" + eventId : "picasso:out-" + (n + 1);
    const row = await db.cashoutAnnouncement.create({ data: {
      ...scope, eventId, source, reference, payoutKey: reference, actor: "fixture", inputHash: "test",
      workspaceId: randomUUID(), ownerCoadminUserId: randomUUID(), gameId, gameName: "Stale name",
      amountCents: 100, status, telegramMessageId: String(++n), publishedAt: new Date(stamp)
    } });
    if (source === "manual") await db.cashoutAnnouncementAudit.create({ data: {
      integrationId: scope.integrationId, announcementId: row.id, actor: "fixture", action: "confirm_completed",
      detail: confirmed ? { verificationMethod: "owner-attestation" } : {}
    } });
    return { id: row.id };
  };
  try {
    const read = () => fetchRanking(db, scope, cutoff, 72);
    await add("milky_way", "2026-12-26T18:40:11.685Z", "automatic");
    await add("juwa2", "2026-12-26T08:05:52.411Z", "automatic");
    await add("ultra_panda", "2026-12-26T06:50:06.514Z", "automatic");
    expect((await read()).hours).toBe(24);
    await add("game_vault", "2026-12-27T04:07:31.209Z", "manual");
    const juwa = await add("juwa", "2026-12-27T04:07:45.731Z", "manual");
    await add("mafia", "2026-12-27T02:22:35.349Z", "manual");
    const stamp = "2026-12-27T06:00:00Z";
    for (const status of ["pending", "held", "unknown", "failed", "removed", "dispatching"]) {
      await add("fire_kirin", stamp, "automatic", status);
    }
    await add("fire_kirin", stamp, "manual", "published", false);
    for (const data of [{ telegramMessageId: null }, { publishedAt: null }, { channelId: "-1008" }]) {
      await db.cashoutAnnouncement.update({ where: await add("fire_kirin", stamp, "automatic"), data });
    }
    const result = await read();
    expect(result.hours).toBe(6);
    expect(result.games.map(g => g.name)).toEqual(["Juwa", "Game Vault", "Mafia"]);
    await db.cashoutAnnouncement.update({ where: juwa, data: { amountCents: 999999 } });
    expect(await read()).toEqual(result);
    await db.cashoutAnnouncement.update({ where: juwa, data: { revision: 2, operation: "edit", gameId: "vb_link" } });
    expect((await read()).games.map(g => g.name)).toEqual(["Dragon Fury", "Game Vault", "Mafia"]);
    await add("mafia", "2026-12-27T02:12:00Z", "automatic");
    expect((await read()).games[0]?.name).toBe("Mafia");
  } finally {
    await db.cashoutAnnouncementAudit.deleteMany({ where: { integrationId: scope.integrationId } });
    await db.cashoutAnnouncement.deleteMany({ where: { integrationId: scope.integrationId } });
    await db.$disconnect();
  }
});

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
  const fake = vi.fn(async () => Response.json(catalog));
  vi.stubGlobal("fetch", fake);
  const send = vi.fn(async (_token: string, _channel: string, _text: string) => ({ messageId: 7 }));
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
    const activity = async (gameId: string, age: number, messageId: string, manual = false) => {
      const eventId = randomUUID();
      const reference = manual ? "manual:" + eventId : "picasso:out-" + messageId;
      const row = await db.cashoutAnnouncement.create({ data: { ...scope, workspaceId: workspace.id, ownerCoadminUserId: user.id,
        eventId, reference, payoutKey: reference, actor: "fixture", inputHash: "test", source: manual ? "manual" : "automatic",
        gameId, gameName: "Obsolete name", amountCents: 123, status: "published", telegramMessageId: messageId,
        publishedAt: new Date(Date.now() - age * 3600000) } });
      if (manual) await db.cashoutAnnouncementAudit.create({ data: { integrationId: bot.id, announcementId: row.id,
        actor: "fixture", action: "confirm_completed", detail: { verificationMethod: "owner-attestation" } } });
    };
    await activity("juwa2", 1, "11", true);
    await activity("ultra_panda", 5, "12");
    await activity("fire_kirin", 11, "13");
    const preview = (await post("preview", { maxHours: 72 })).json().html;
    expect(preview).toBe(formatTopGames(ranking));
    expect((await post("preview", { maxHours: 3 })).json().html).toBeNull();
    expect(await db.topGamePublication.count({ where: scope })).toBe(0);
    expect((await post("settings", settings)).statusCode).toBe(200);
    expect(await scheduleTopGames(db, new Date())).toBeUndefined();
    const first = await queue();
    await Promise.all([worker().processJob(first), worker().processJob(first)]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![2]).toBe(preview);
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
    await db.cashoutAnnouncement.updateMany({ where: { ...scope, gameId: "juwa2" }, data: { status: "removed" } });
    await worker().processJob(skip);
    await db.cashoutAnnouncement.updateMany({ where: { ...scope, gameId: "juwa2" }, data: { status: "published" } });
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
    await db.cashoutAnnouncement.deleteMany({ where: scope });
    await db.cashoutAnnouncementSettings.deleteMany({ where: scope });
    await db.leaderboardBotIntegration.delete({ where: { id: bot.id } });
    await db.user.delete({ where: { id: user.id } });
    await db.workspace.delete({ where: { id: workspace.id } });
    await db.$disconnect();
  }
}, 30000);
