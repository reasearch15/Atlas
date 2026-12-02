import { describe, expect, it, vi } from "vitest";
import { encryptSecret } from "@atlas/shared/session-encryption";
import {
  createFakeLeaderboardTelegramClient,
  LeaderboardTelegramApiError,
} from "./leaderboard-telegram.client";
import { LeaderboardTelegramOutboxService } from "./leaderboard-telegram.outbox";
import { LeaderboardTelegramProcessor } from "./leaderboard-telegram.processor";
import { createMemoryPrisma } from "./leaderboard-telegram.test-harness";
import { WinnerAnnouncementRecoveryService } from "./winner-announcement-recovery";

const workspaceId = "11111111-1111-4111-8111-111111111111";
const ownerId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const competitionId = "f9db36db-d526-47bb-8942-91e316e2cf19";
const contactId = "b1e1e379-82bf-494c-aa45-0de204e72209";
const channelId = "-1003981197633";
const encryptionKey = "k".repeat(64);

function setup(postingEnabled = true) {
  const prisma = createMemoryPrisma();
  const integrationId = crypto.randomUUID();
  prisma._state.integrations.push({
    id: integrationId,
    workspaceId,
    ownerCoadminUserId: ownerId,
    encryptedBotToken: encryptSecret("token", encryptionKey),
    postingEnabled,
    channelId,
    disconnectedAt: null,
    persistentMessageId: null,
    persistentMessageCompetitionId: null,
    lastPublicTop10Json: [],
    lastError: null,
  });
  prisma._state.competitions.push({
    id: competitionId,
    workspaceId,
    ownerCoadminUserId: ownerId,
    status: "FINALIZED",
    sequence: 75,
    prizePoolCents: 1000,
    startsAt: new Date(),
    endsAt: new Date(),
    finalizedAt: new Date(),
    snapshot: {
      winnersLockedAt: new Date(),
      winnersJson: [{ crmContactId: contactId }],
    },
  });
  prisma._state.contacts.push({
    id: contactId,
    workspaceId,
    displayName: "Winner",
    chats: [],
  });
  prisma._state.payouts.push({
    id: crypto.randomUUID(),
    workspaceId,
    ownerCoadminUserId: ownerId,
    competitionId,
    crmContactId: contactId,
    prizeRank: 1,
    leaderboardRank: 1,
    payoutCents: 1000,
    crmContact: prisma._state.contacts[0],
  });
  prisma._state.candidates.push({
    competitionId,
    ownerCoadminUserId: ownerId,
    crmContactId: contactId,
    leaderboardRank: 1,
    membershipStatus: "ELIGIBLE",
  });
  const wakes: string[] = [];
  const outbox = new LeaderboardTelegramOutboxService(prisma, async (id) => {
    wakes.push(id);
  });
  return { prisma, outbox, wakes, integrationId };
}

describe("public winner announcement", () => {
  it("durably creates each results artifact job once across repeated scheduler projection", async () => {
    const { prisma, outbox } = setup();
    const input = { workspaceId, ownerCoadminUserId: ownerId, competitionId };
    await outbox.enqueueFinalizationJobsTx(prisma, input);
    await outbox.enqueueFinalizationJobsTx(prisma, input);
    expect(prisma._state.outbox).toHaveLength(3);
    expect(prisma._state.outbox.map((row: any) => row.jobType).sort()).toEqual([
      "POST_PUBLIC_RESULTS",
      "PUBLISH_FINAL_LEADERBOARD",
      "PUBLISH_WINNERS_PICTURE",
    ]);
  });

  it("persists Telegram message ID before marking the outbox successful", async () => {
    const { prisma, outbox } = setup();
    const id = await outbox.enqueuePostResults(
      workspaceId,
      ownerId,
      competitionId,
    );
    const telegram = createFakeLeaderboardTelegramClient({
      bots: new Map([["token", { id: 1, isBot: true, firstName: "Bot" }]]),
      chats: new Map([
        [
          Number(channelId),
          {
            id: Number(channelId),
            type: "channel",
            messages: [],
            members: new Map(),
            nextMessageId: 10,
          },
        ],
      ]),
    });
    await new LeaderboardTelegramProcessor({
      prisma,
      encryptionKey,
      outbox,
      client: telegram,
    }).processJob(id);
    expect(
      prisma._state.outbox[0].status,
      JSON.stringify(prisma._state.outbox[0]),
    ).toBe("SUCCEEDED");
    expect(prisma._state.artifacts[0]).toMatchObject({
      artifactType: "PUBLIC_RESULTS",
      status: "SENT",
      messageId: "10",
    });
  });

  it("records posting disabled as a failure and sends nothing", async () => {
    const { prisma, outbox } = setup(false);
    const id = await outbox.enqueuePostResults(
      workspaceId,
      ownerId,
      competitionId,
    );
    const chat = {
      id: Number(channelId),
      type: "channel",
      messages: [],
      members: new Map(),
      nextMessageId: 10,
    };
    const telegram = createFakeLeaderboardTelegramClient({
      bots: new Map([["token", { id: 1, isBot: true, firstName: "Bot" }]]),
      chats: new Map([[Number(channelId), chat]]),
    });
    await new LeaderboardTelegramProcessor({
      prisma,
      encryptionKey,
      outbox,
      client: telegram,
    }).processJob(id);
    expect(prisma._state.outbox[0]).toMatchObject({
      status: "FAILED",
      lastErrorCode: "POSTING_DISABLED",
    });
    expect(chat.messages).toHaveLength(0);
  });

  it("retries a definite Telegram rejection without leaving an ambiguous reservation", async () => {
    const { prisma, outbox } = setup();
    const id = await outbox.enqueuePostResults(
      workspaceId,
      ownerId,
      competitionId,
    );
    const failures = new Map([
      [
        "token:sendMessage",
        new LeaderboardTelegramApiError({
          httpStatus: 429,
          telegramErrorCode: 429,
          description: "Too Many Requests",
          retryAfterSeconds: 1,
          permanent: false,
        }),
      ],
    ]);
    const chat = {
      id: Number(channelId),
      type: "channel",
      messages: [],
      members: new Map(),
      nextMessageId: 10,
    };
    const telegram = createFakeLeaderboardTelegramClient({
      bots: new Map([["token", { id: 1, isBot: true, firstName: "Bot" }]]),
      chats: new Map([[Number(channelId), chat]]),
      failures,
    });
    const processor = new LeaderboardTelegramProcessor({
      prisma,
      encryptionKey,
      outbox,
      client: telegram,
    });
    await processor.processJob(id);
    expect(prisma._state.outbox[0].status).toBe("RETRY_SCHEDULED");
    expect(prisma._state.artifacts).toHaveLength(0);
    failures.clear();
    await processor.processJob(id);
    expect(prisma._state.outbox[0].status).toBe("SUCCEEDED");
    expect(prisma._state.artifacts[0].messageId).toBe("10");
  });
});

describe("permanent competition publication", () => {
  function setupChannel() {
    const { prisma, outbox } = setup();
    const chat = { id: Number(channelId), type: "channel", messages: [], members: new Map(), nextMessageId: 10 };
    const failures = new Map<string, LeaderboardTelegramApiError>();
    const client = createFakeLeaderboardTelegramClient({
      bots: new Map([["token", { id: 1, isBot: true, firstName: "Bot" }]]),
      chats: new Map([[Number(channelId), chat]]),
      failures
    });
    const newWorker = () => new LeaderboardTelegramProcessor({ prisma, encryptionKey, outbox, client });
    return { prisma, outbox, chat, failures, newWorker };
  }

  it.each(["before", "after"])("keeps each historical picture when the next live board starts %s publication", async (order) => {
    const { prisma, outbox, chat, newWorker } = setupChannel();
    const worker = newWorker();
    const first = prisma._state.competitions[0];
    const integration = prisma._state.integrations[0];

    async function refresh(id: string) {
      await worker.processJob(await outbox.enqueueRefresh(workspaceId, ownerId, id));
    }

    async function publishRound(id: string) {
      await outbox.enqueueFinalizationJobsTx(prisma, { workspaceId, ownerCoadminUserId: ownerId, competitionId: id });
      const jobs = await outbox.wakeFinalizationJobs(ownerId, id);
      await Promise.all(jobs.flatMap((jobId) => [worker.processJob(jobId), worker.processJob(jobId)]));
    }

    first.status = "FROZEN";
    await refresh(first.id);
    const frozen = prisma._state.artifacts.find((a) => a.artifactType === "FROZEN_LEADERBOARD");
    expect(frozen).toMatchObject({ competitionId: first.id, status: "SENT" });
    expect(integration.persistentMessageId).toBeNull();

    first.status = "FINALIZED";
    const second = { ...first, id: "second-round", sequence: 76, status: "ACTIVE" };
    prisma._state.competitions.push(second);
    if (order === "before") await refresh(second.id);
    const liveBefore = integration.persistentMessageId;
    await publishRound(first.id);
    expect(integration.persistentMessageId).toBe(liveBefore);

    const archivedBoard = prisma._state.artifacts.find((a) => a.artifactType === "FINAL_LEADERBOARD");
    expect(archivedBoard).toMatchObject({ competitionId: first.id, status: "SENT" });
    expect(archivedBoard.messageId).not.toBe(liveBefore);
    if (order === "after") {
      // A legacy release could have put the historical card in the active cursor.
      integration.persistentMessageId = archivedBoard.messageId;
      integration.persistentMessageCompetitionId = first.id;
      await refresh(second.id);
    }
    const secondLive = integration.persistentMessageId;
    expect(integration.persistentMessageCompetitionId).toBe(second.id);

    second.status = "FINALIZED";
    await publishRound(second.id);
    const third = { ...second, id: "third-round", sequence: 77, status: "ACTIVE" };
    prisma._state.competitions.push(third);
    await refresh(third.id);
    expect(integration.persistentMessageCompetitionId).toBe(third.id);
    expect(chat.messages.find((message) => String(message.messageId) === secondLive)?.deleted).toBe(true);

    for (const artifact of prisma._state.artifacts) {
      expect(chat.messages.find((message) => String(message.messageId) === artifact.messageId)?.deleted).not.toBe(true);
    }
    const pictures = prisma._state.artifacts.filter((a) => a.artifactType === "WINNERS_PICTURE");
    expect(pictures.map((a) => a.competitionId).sort()).toEqual([first.id, second.id].sort());
    for (const picture of pictures) {
      expect(chat.messages.find((message) => String(message.messageId) === picture.messageId)).toMatchObject({
        photo: true,
        caption: expect.stringContaining("Final results")
      });
    }
  });

  it("recovers a rejected picture after the old retry limit and a worker restart", async () => {
    const { prisma, outbox, chat, failures, newWorker } = setupChannel();
    await outbox.enqueueFinalizationJobsTx(prisma, { workspaceId, ownerCoadminUserId: ownerId, competitionId });
    const pictureJob = prisma._state.outbox.find((job) => job.jobType === "PUBLISH_WINNERS_PICTURE");
    pictureJob.attemptCount = 12;
    failures.set("token:sendPhoto", new LeaderboardTelegramApiError({
      httpStatus: 429, description: "Too Many Requests", retryAfterSeconds: 1, permanent: false
    }));
    await newWorker().processJob(pictureJob.id);
    expect(pictureJob.status).toBe("RETRY_SCHEDULED");
    expect(prisma._state.artifacts).toHaveLength(0);

    failures.clear();
    const restarted = newWorker();
    await Promise.all([restarted.processJob(pictureJob.id), restarted.processJob(pictureJob.id)]);
    expect(pictureJob.status).toBe("SUCCEEDED");
    expect(prisma._state.artifacts).toEqual([expect.objectContaining({ artifactType: "WINNERS_PICTURE", status: "SENT" })]);
    expect(chat.messages).toHaveLength(1);
  });

  it("does not resend a picture after a restart loses the database acknowledgement", async () => {
    const { prisma, outbox, chat, newWorker } = setupChannel();
    await outbox.enqueueFinalizationJobsTx(prisma, { workspaceId, ownerCoadminUserId: ownerId, competitionId });
    const job = prisma._state.outbox.find((row) => row.jobType === "PUBLISH_WINNERS_PICTURE");
    const acknowledgement = vi.spyOn(prisma.leaderboardTelegramArtifact, "update");
    acknowledgement.mockRejectedValueOnce(new Error("database disconnected after send"));

    await newWorker().processJob(job.id);
    expect(job.status).toBe("RETRY_SCHEDULED");
    expect(chat.messages).toHaveLength(1);
    await newWorker().processJob(job.id);
    expect(job).toMatchObject({ status: "FAILED", lastErrorCode: "DELIVERY_AMBIGUOUS" });
    expect(prisma._state.artifacts[0].status).toBe("RESERVED");
    expect(chat.messages).toHaveLength(1);
  });
});

describe("winner announcement recovery", () => {
  it("dry-run identifies a missing announcement without enqueueing or waking", async () => {
    const { prisma, outbox, wakes } = setup();
    const report = await new WinnerAnnouncementRecoveryService(
      prisma,
      outbox,
    ).inspect({ now: new Date() });
    expect(report[0]).toMatchObject({
      classification: "MISSING",
      proposedAction: "CREATE_ANNOUNCEMENT_JOB",
    });
    expect(prisma._state.outbox).toHaveLength(0);
    expect(wakes).toHaveLength(0);
  });

  it("skips a delivered winners picture as an equivalent public announcement", async () => {
    const { prisma, outbox } = setup();
    prisma._state.artifacts.push({
      id: crypto.randomUUID(),
      competitionId,
      artifactType: "WINNERS_PICTURE",
      status: "SENT",
      messageId: "99",
      chatId: channelId,
    });
    const report = await new WinnerAnnouncementRecoveryService(
      prisma,
      outbox,
    ).inspect({ now: new Date() });
    expect(report[0]).toMatchObject({
      classification: "ALREADY_ANNOUNCED",
      proposedAction: "SKIP",
    });
  });

  it("reuses and wakes an existing pending deterministic job", async () => {
    const { prisma, outbox, wakes } = setup();
    const id = await outbox.enqueuePostResults(
      workspaceId,
      ownerId,
      competitionId,
    );
    wakes.length = 0;
    const report = await new WinnerAnnouncementRecoveryService(
      prisma,
      outbox,
    ).inspect({ execute: true, now: new Date() });
    expect(report[0]).toMatchObject({
      classification: "PENDING",
      proposedAction: "WAKE_EXISTING_JOB",
    });
    expect(prisma._state.outbox).toHaveLength(1);
    expect(wakes).toEqual([id]);
  });

  it("blocks ambiguous reserved delivery and never wakes it", async () => {
    const { prisma, outbox, wakes } = setup();
    prisma._state.artifacts.push({
      id: crypto.randomUUID(),
      competitionId,
      artifactType: "PUBLIC_RESULTS",
      status: "RESERVED",
      messageId: null,
      chatId: channelId,
    });
    const report = await new WinnerAnnouncementRecoveryService(
      prisma,
      outbox,
    ).inspect({ execute: true, now: new Date() });
    expect(report[0]).toMatchObject({
      classification: "NEEDS_MANUAL_REVIEW",
      duplicateRisk: "HIGH",
    });
    expect(wakes).toHaveLength(0);
  });
});
