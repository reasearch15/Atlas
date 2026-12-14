import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { encryptSecret } from "@atlas/shared/session-encryption";
import { LeaderboardTelegramOutboxService } from "../leaderboard/telegram/leaderboard-telegram.outbox";
import { LeaderboardTelegramProcessor } from "../leaderboard/telegram/leaderboard-telegram.processor";
import { LeaderboardTelegramApiError, type LeaderboardTelegramClient } from "../leaderboard/telegram/leaderboard-telegram.client";
import { EngagementService } from "../engagement/engagement.service";
import { PrismaClient } from "@prisma/client";
import { afterEach, expect, it, vi } from "vitest";
import { cashoutAnnouncementRoutes, formatCashoutAnnouncement } from "./cashout-announcement.routes";

afterEach(() => vi.unstubAllEnvs());

it("renders the approved template using exact cents and safe Telegram text", () => {
  const text = formatCashoutAnnouncement("A & <B>", 123405);
  expect(text).toContain("✨🌟 <b>HURRAY!</b> 🌟✨");
  expect(text).toContain("<b>Game:</b> A &amp; &lt;B&gt;");
  expect(text).toContain("<b>Cash-out:</b> $1,234.05");
  expect(text.split("\n\n")).toHaveLength(6);
});

it.runIf(Boolean(process.env.CASHOUT_INTEGRATION_TEST_DATABASE))("queues admin-confirmed manual payments directly and keeps automatic eligibility independent", async () => {
  const prisma = new PrismaClient({ datasourceUrl: process.env.CASHOUT_INTEGRATION_TEST_DATABASE });
  const app = Fastify();
  const workspace = await prisma.workspace.create({ data: { name: "Cashout test", slug: randomUUID() } });
  const owner = await prisma.user.create({ data: { workspaceId: workspace.id, name: "Test owner", passwordHash: "fixture", role: "COADMIN" } });
  const encryptionKey = "k".repeat(64);
  const integration = await prisma.leaderboardBotIntegration.create({ data: {
    workspaceId: workspace.id, ownerCoadminUserId: owner.id, channelId: "-100123", postingEnabled: true, encryptedBotToken: encryptSecret("fixture-bot", encryptionKey)
  } });
  const secondOwner = await prisma.user.create({ data: { workspaceId: workspace.id, name: "Second test owner", passwordHash: "fixture", role: "COADMIN" } });
  const secondIntegration = await prisma.leaderboardBotIntegration.create({ data: {
    workspaceId: workspace.id, ownerCoadminUserId: secondOwner.id, channelId: "-100124", postingEnabled: true,
    encryptedBotToken: encryptSecret("other-fixture-bot", encryptionKey), engagementContentMode: "POLL"
  } });
  const question = await prisma.engagementQuestion.create({ data: {
    externalId: randomUUID().slice(0, 24), category: "Fixture", question: "What fits this fixture?",
    option1: "A", option2: "B", option3: "C", option4: "D"
  } });
  const thought = await prisma.engagementThought.create({ data: {
    externalId: randomUUID().slice(0, 24), category: "Funny", text: "A test thought for the isolated channel."
  } });
  try {
    const token = randomUUID();
    const headers = { authorization: "Bearer " + token };
    vi.stubEnv("PICASSO_ATLAS_TOKEN", token);
    vi.stubEnv("PICASSO_ATLAS_INTEGRATION_ID", integration.id);
    vi.stubEnv("PICASSO_ATLAS_CHANNEL_ID", "-100123");
    vi.stubEnv("PICASSO_PUBLICATION_APPROVED", "false");
    vi.stubEnv("PICASSO_VERIFICATION_STANDARD", "");
    const committedWakes: string[] = [];
    let failWake = false;
    const sendWake = vi.fn(async (jobId: string) => {
      // This query is outside the intake transaction. A premature wake cannot see the row.
      const job = await prisma.leaderboardTelegramOutbox.findUniqueOrThrow({ where: { id: jobId } });
      committedWakes.push(job.id);
      if (failWake) throw new Error("Redis unavailable");
    });
    const dispatchOutbox = new LeaderboardTelegramOutboxService(prisma, sendWake);
    app.decorate("prisma", prisma);
    app.decorate("leaderboardTelegramOutbox", dispatchOutbox);
    let workerRunning = true;
    app.decorate("leaderboardTelegramWorker", {
      isRunning: () => workerRunning,
      isPaused: () => false,
      client: Promise.resolve({ status: "ready" })
    } as unknown as FastifyInstance["leaderboardTelegramWorker"]);
    await app.register(cashoutAnnouncementRoutes);
    const call = (url: string, payload: object) => app.inject({ method: "POST", url, headers, payload });
    const base = { gameId: "juwa", gameName: "Juwa", amountCents: 505, actor: "staff-a", completed: true };
    const manual = { ...base, eventId: randomUUID(), reference: "picasso:out-7", source: "manual" };
    expect((await app.inject({ method: "POST", url: "/events", payload: manual })).statusCode).toBe(403);
    const held = (await call("/events", manual)).json();
    expect(held.status).toBe("held");
    expect(sendWake).not.toHaveBeenCalled();
    expect((await call("/events", manual)).json().id).toBe(held.id);
    expect((await call("/events", { ...manual, eventId: randomUUID(), actor: "staff-c" })).statusCode).toBe(409);
    expect((await call("/events", { ...manual, amountCents: 506 })).statusCode).toBe(409);
    vi.stubEnv("PICASSO_ATLAS_INTEGRATION_ID", secondIntegration.id);
    vi.stubEnv("PICASSO_ATLAS_CHANNEL_ID", "-100124");
    expect((await app.inject({ method: "GET", url: "/", headers })).json().announcements).toEqual([]);
    expect((await call("/" + held.id + "/actions", { actor: "staff-b", command: "release", reason: "wrong scope" })).statusCode).toBe(404);
    vi.stubEnv("PICASSO_ATLAS_INTEGRATION_ID", integration.id);
    vi.stubEnv("PICASSO_ATLAS_CHANNEL_ID", "-100123");
    const action = (payload: object) => call("/" + held.id + "/actions", payload);
    expect((await action({ actor: "staff-a", command: "release", reason: "operator attempted release while disabled" })).statusCode).toBe(409);
    expect((await call("/events", { ...manual, eventId: randomUUID(), reference: "invalid reference" })).statusCode).toBe(400);
    expect((await call("/events", { ...manual, eventId: randomUUID(), completed: false })).statusCode).toBe(400);
    const settingsRead = async () => (await app.inject({ method: "GET", url: "/", headers })).json().settings;
    expect(await settingsRead()).toEqual({ automatic: false, manual: false });
    const deniedSettings = await call("/settings", { actor: "staff-a", automatic: true, manual: true });
    expect(deniedSettings.statusCode).toBe(409);
    expect(deniedSettings.json().code).toBe("PUBLICATION_NOT_APPROVED");
    expect(await settingsRead()).toEqual({ automatic: false, manual: false });
    vi.stubEnv("PICASSO_PUBLICATION_APPROVED", "true");
    const saved = await call("/settings", { actor: "staff-a", automatic: false, manual: true });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ automatic: false, manual: true });
    expect(await settingsRead()).toMatchObject({ automatic: false, manual: true });
    vi.stubEnv("PICASSO_ATLAS_INTEGRATION_ID", secondIntegration.id);
    vi.stubEnv("PICASSO_ATLAS_CHANNEL_ID", "-100124");
    expect(await settingsRead()).toEqual({ automatic: false, manual: false });
    expect((await call("/settings", { actor: "staff-b", automatic: true, manual: false })).json()).toEqual({ automatic: true, manual: false });
    vi.stubEnv("PICASSO_ATLAS_INTEGRATION_ID", integration.id);
    vi.stubEnv("PICASSO_ATLAS_CHANNEL_ID", "-100123");
    expect(await settingsRead()).toMatchObject({ automatic: false, manual: true });

    const direct = { ...base, source: "manual", eventId: randomUUID(), gameId: "yolo", gameName: "YOLO" };
    failWake = true;
    const queued = (await call("/events", direct)).json();
    expect(queued.status).toBe("pending");
    const queuedJob = await prisma.leaderboardTelegramOutbox.findUniqueOrThrow({ where: { idempotencyKey: "cashout:" + queued.id + ":1" } });
    await vi.waitFor(() => expect(committedWakes).toContain(queuedJob.id));
    expect((await prisma.leaderboardTelegramOutbox.findUniqueOrThrow({ where: { id: queuedJob.id } })).status).toBe("QUEUED");
    failWake = false;
    await dispatchOutbox.resumePending();
    expect(committedWakes.filter(id => id === queuedJob.id)).toHaveLength(2);
    expect((await call("/events", direct)).json().id).toBe(queued.id);
    const attestation = await prisma.cashoutAnnouncementAudit.findMany({ where: { announcementId: queued.id } });
    expect(attestation).toMatchObject([{ action: "confirm_completed", actor: "staff-a",
      detail: { verificationMethod: "owner-attestation" } }]);
    expect(await prisma.cashoutAnnouncement.findUniqueOrThrow({ where: { id: queued.id } })).toMatchObject({
      reference: "manual:" + direct.eventId, verifier: "staff-a", verificationReference: null
    });
    expect((await call("/events", { ...direct, amountCents: 506 })).json().code).toBe("SUBMISSION_CONFLICT");
    expect((await call("/events", manual)).json().status).toBe("held");
    vi.stubEnv("PICASSO_VERIFICATION_STANDARD", "staff-attestation");
    expect((await call("/settings", { actor: "staff-a", automatic: true, manual: true })).statusCode).toBe(200);
    const old = { ...base, eventId: randomUUID(), reference: "picasso:out-6", source: "automatic", occurredAt: "2026-01-01T00:00:00.000Z" };
    expect((await call("/events", old)).json().status).toBe("held");
    const automatic = { ...old, eventId: randomUUID(), reference: "picasso:out-8", occurredAt: new Date().toISOString() };
    expect((await call("/events", automatic)).json().status).toBe("pending");
    expect((await call("/events", automatic)).json().status).toBe("pending");
    expect((await call("/events", { ...automatic, eventId: randomUUID(), reference: "picasso:out-7" })).statusCode).toBe(409);
    expect((await action({ actor: "staff-a", command: "release", reason: "same admin sends previously held payout" })).statusCode).toBe(200);
    expect(await prisma.leaderboardTelegramOutbox.count({ where: { workspaceId: workspace.id, jobType: "PUBLISH_CASHOUT_ANNOUNCEMENT" } })).toBe(3);
    const automaticRow = await prisma.cashoutAnnouncement.findFirstOrThrow({ where: { eventId: automatic.eventId } });
    const autoJob = await prisma.leaderboardTelegramOutbox.findUniqueOrThrow({ where: { idempotencyKey: "cashout:" + automaticRow.id + ":1" } });
    await vi.waitFor(() => expect(committedWakes.filter(id => id === autoJob.id)).toHaveLength(2));
    const manualJob = await prisma.leaderboardTelegramOutbox.findUniqueOrThrow({ where: { idempotencyKey: "cashout:" + queued.id + ":1" } });
    const sendMessage = vi.fn().mockResolvedValueOnce({ messageId: 20 })
      .mockRejectedValueOnce(new LeaderboardTelegramApiError({ httpStatus: 429, description: "Retry later", retryAfterSeconds: 120, permanent: false }))
      .mockRejectedValueOnce(new Error("Response lost"));
    const outbox = new LeaderboardTelegramOutboxService(prisma, async () => {});
    const client = {
      getMe: async () => ({ id: 1 }),
      getChatMember: async () => ({ status: "administrator", canPostMessages: true }),
      sendMessage
    } as unknown as LeaderboardTelegramClient;
    const processor = new LeaderboardTelegramProcessor({ prisma, outbox, client, encryptionKey });
    await Promise.all([processor.processJob(autoJob.id), processor.processJob(autoJob.id)]);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]?.[2]).toBe(formatCashoutAnnouncement("Juwa", 505));
    expect((await prisma.cashoutAnnouncement.findUniqueOrThrow({ where: { id: automaticRow.id } })).telegramMessageId).toBe("20");
    await processor.processJob(manualJob.id);
    const retry = await prisma.leaderboardTelegramOutbox.findUniqueOrThrow({ where: { id: manualJob.id } });
    expect(retry.status).toBe("RETRY_SCHEDULED");
    expect(retry.nextAttemptAt!.getTime() - Date.now()).toBeGreaterThan(110_000);
    const deliveryHealth = async () => (await app.inject({ method: "GET", url: "/delivery-health", headers })).json();
    expect((await app.inject({ method: "GET", url: "/delivery-health" })).statusCode).toBe(403);
    expect(await deliveryHealth()).toMatchObject({ workerReady: true, failed: 0, unknown: 0, stuck: 0 });
    workerRunning = false;
    expect(await deliveryHealth()).toMatchObject({ workerReady: false });
    workerRunning = true;
    const wakesBeforeDelayedReplay = sendWake.mock.calls.length;
    expect((await call("/events", direct)).json().id).toBe(queued.id);
    expect(sendWake).toHaveBeenCalledTimes(wakesBeforeDelayedReplay);
    await prisma.leaderboardTelegramOutbox.update({ where: { id: manualJob.id }, data: { nextAttemptAt: new Date(0) } });
    expect(await deliveryHealth()).toMatchObject({ stuck: 1 });
    await processor.processJob(manualJob.id);
    await processor.processJob(manualJob.id);
    expect(sendMessage).toHaveBeenCalledTimes(3);
    expect(sendMessage.mock.calls[2]?.[2]).toBe(formatCashoutAnnouncement("YOLO", 505));
    expect((await prisma.cashoutAnnouncement.findUniqueOrThrow({ where: { id: queued.id } })).status).toBe("unknown");
    expect(await deliveryHealth()).toMatchObject({ unknown: 1 });
    const directAction = (payload: object) => call("/" + queued.id + "/actions", payload);
    expect((await directAction({ actor: "staff-a", command: "retry", reason: "would duplicate an uncertain send" })).statusCode).toBe(409);
    expect((await directAction({ actor: "staff-a", command: "reconcile", reason: "located send in test channel", messageId: "21" })).statusCode).toBe(200);
    expect((await prisma.cashoutAnnouncement.findUniqueOrThrow({ where: { id: queued.id } })).telegramMessageId).toBe("21");

    const separate = { ...direct, eventId: randomUUID() };
    const retries = await Promise.all([call("/events", separate), call("/events", separate)]);
    expect(retries.map(response => response.statusCode)).toEqual([200, 200]);
    const separateId = retries[0].json().id;
    expect(separateId).not.toBe(queued.id);
    expect(retries[1].json().id).toBe(separateId);
    expect(await prisma.leaderboardTelegramOutbox.count({ where: { idempotencyKey: "cashout:" + separateId + ":1" } })).toBe(1);
    await call("/settings", { actor: "staff-a", automatic: true, manual: false });
    const disabled = { ...direct, eventId: randomUUID() };
    expect((await call("/events", disabled)).json().code).toBe("MANUAL_DISABLED");
    expect(await prisma.cashoutAnnouncement.count({ where: { eventId: disabled.eventId } })).toBe(0);
    expect((await call("/events", separate)).json().id).toBe(separateId);

    const retired = await prisma.leaderboardTelegramOutbox.create({ data: {
      workspaceId: workspace.id, ownerCoadminUserId: owner.id, botIntegrationId: integration.id,
      jobType: "RUN_ENGAGEMENT_DAILY_DRAW", idempotencyKey: "retired:" + randomUUID()
    }});
    const retiredRetry = await prisma.leaderboardTelegramOutbox.create({ data: {
      workspaceId: workspace.id, ownerCoadminUserId: owner.id, botIntegrationId: integration.id,
      jobType: "ANNOUNCE_ENGAGEMENT_DAILY_DRAW", status: "RETRY_SCHEDULED", idempotencyKey: "retired:" + randomUUID()
    }});
    const historical = await prisma.leaderboardTelegramOutbox.create({ data: {
      workspaceId: workspace.id, ownerCoadminUserId: owner.id, botIntegrationId: integration.id,
      jobType: "RUN_ENGAGEMENT_DAILY_DRAW", status: "FAILED", idempotencyKey: "retired:" + randomUUID()
    }});
    await processor.processJob(retired.id);
    await outbox.resumePending();
    expect((await prisma.leaderboardTelegramOutbox.findUniqueOrThrow({ where: { id: retired.id } })).status).toBe("CANCELLED");
    expect((await prisma.leaderboardTelegramOutbox.findUniqueOrThrow({ where: { id: retiredRetry.id } })).status).toBe("CANCELLED");
    expect((await prisma.leaderboardTelegramOutbox.findUniqueOrThrow({ where: { id: historical.id } })).status).toBe("FAILED");
    await prisma.leaderboardBotIntegration.update({ where: { id: integration.id }, data: { engagementContentMode: "THOUGHT" } });
    const engagement = new EngagementService(prisma, outbox, "POLL");
    await engagement.sweep(new Date("2026-12-13T13:00:00Z"));
    expect(await prisma.engagementThoughtPost.count({ where: { botIntegrationId: integration.id } })).toBeGreaterThan(0);
    expect(await prisma.leaderboardTelegramOutbox.count({ where: { workspaceId: workspace.id, jobType: "POST_ENGAGEMENT_THOUGHT" } })).toBe(1);
    expect(await prisma.engagementPoll.count({ where: { botIntegrationId: integration.id } })).toBe(0);
    expect(await prisma.engagementPoll.count({ where: { botIntegrationId: secondIntegration.id } })).toBeGreaterThan(0);
    expect(await prisma.engagementThoughtPost.count({ where: { botIntegrationId: secondIntegration.id } })).toBe(0);
    expect(await prisma.leaderboardTelegramOutbox.count({ where: { workspaceId: workspace.id, jobType: "RUN_ENGAGEMENT_DAILY_DRAW" } })).toBe(2);
    expect(await prisma.engagementDailyDraw.count({ where: { workspaceId: workspace.id } })).toBe(0);
    const now = new Date();
    const pollFixture = {
      workspaceId: workspace.id, ownerCoadminUserId: owner.id, botIntegrationId: integration.id,
      channelId: "-100123", opensAt: now, closesAt: now, chicagoDate: "2026-12-13", postedAt: now
    };
    await prisma.engagementPoll.createMany({ data: [
      { ...pollFixture, slotKey: "cleanup-settled", status: "SETTLED", closeEditedAt: now,
        telegramPollId: randomUUID(), telegramMessageId: "123", telegramHeaderMessageId: "122" },
      { ...pollFixture, slotKey: "cleanup-open", status: "OPEN", telegramPollId: randomUUID(), telegramMessageId: "124" },
      { ...pollFixture, slotKey: "cleanup-legacy", status: "SETTLED", closeEditedAt: now, telegramMessageId: "125" },
      { ...pollFixture, slotKey: "cleanup-old", status: "SETTLED", closeEditedAt: now, postedAt: new Date(0),
        telegramPollId: randomUUID(), telegramMessageId: "126" }
    ]});
    const manifest = await engagement.planPollChannelCleanup(owner.id);
    expect(manifest.deleteMessages.map(message => message.messageId).sort()).toEqual(["122", "123"]);
    expect(manifest.skipped.map(entry => entry.reason)).toEqual(expect.arrayContaining([
      "Native poll closure has not been confirmed", "Outside the safe Bot API deletion window"
    ]));
    await expect(engagement.executePollChannelCleanup({
      ownerCoadminUserId: owner.id, channelId: "-100123", approvedMessageIds: ["122", "124"], client, token
    })).rejects.toThrow("eligible cleanup manifest");
  } finally {
    await app.close();
    await prisma.leaderboardTelegramOutbox.deleteMany({ where: { workspaceId: workspace.id } });
    await prisma.cashoutAnnouncementAudit.deleteMany({ where: { integrationId: { in: [integration.id, secondIntegration.id] } } });
    await prisma.cashoutAnnouncement.deleteMany({ where: { integrationId: integration.id } });
    await prisma.cashoutAnnouncementSettings.deleteMany({ where: { integrationId: { in: [integration.id, secondIntegration.id] } } });
    await prisma.engagementThoughtPost.deleteMany({ where: { workspaceId: workspace.id } });
    await prisma.engagementThoughtCycle.deleteMany({ where: { workspaceId: workspace.id } });
    await prisma.engagementThought.delete({ where: { id: thought.id } });
    await prisma.engagementPoll.deleteMany({ where: { workspaceId: workspace.id } });
    await prisma.engagementQuestionCycle.deleteMany({ where: { workspaceId: workspace.id } });
    await prisma.engagementQuestion.delete({ where: { id: question.id } });
    await prisma.leaderboardBotIntegration.deleteMany({ where: { id: { in: [integration.id, secondIntegration.id] } } });
    await prisma.user.deleteMany({ where: { id: { in: [owner.id, secondOwner.id] } } });
    await prisma.workspace.delete({ where: { id: workspace.id } });
    await prisma.$disconnect();
  }
});
