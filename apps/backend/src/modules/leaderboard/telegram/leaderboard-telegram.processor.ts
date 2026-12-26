import { dispatchTopGames, unavailableTopGames } from "../../cashout-announcements/top-games";
import { formatCashoutAnnouncement } from "../../cashout-announcements/cashout-announcement.routes";
import type { LeaderboardTelegramArtifactType, LeaderboardTelegramJobType, Prisma, PrismaClient } from "@prisma/client";
import {
  decryptSecret,
  type EncryptedSecret
} from "@atlas/shared/session-encryption";
import { AuditService } from "../../audit/audit.service";
import {
  EngagementService,
  dailyResultIdFromOutboxPayload,
  pollIdFromOutboxPayload,
  thoughtPostIdFromOutboxPayload
} from "../../engagement/engagement.service";
import {
  HttpLeaderboardTelegramClient,
  LeaderboardTelegramApiError,
  type LeaderboardTelegramClient
} from "./leaderboard-telegram.client";
import type { LeaderboardTelegramOutboxService } from "./leaderboard-telegram.outbox";
import {
  CLAIMABLE_OUTBOX_STATUSES,
  clearRefreshDirty,
  isRefreshPayloadDirty
} from "./leaderboard-telegram.outbox";
import { isLeaderboardPrizeEligible } from "../prize-eligibility";
import { withRanks } from "../ranking";
import {
  formatCurrentStateRankAnnouncement,
  formatPublicResultsMessage
} from "./public-message";
import { publishPublicLeaderboardSnapshot } from "./public-leaderboard-publisher";
import {
  PUBLIC_LEADERBOARD_CONTACT_IDENTITY_SELECT,
  resolveAndHealPublicLeaderboardDisplayName
} from "./public-leaderboard-identity";
import { toPublicLeaderboardDisplayName } from "./public-display-name";
import { renderWinnersPictureCard } from "./winners-picture-card";
import {
  formatPersonalAnnouncementDm,
  formatPersonalFinalResultMessage
} from "./personal-rank-message";
import {
  announcementKindToPlayerKind,
  decidePlayerNotification
} from "./player-notification-policy";

const MAX_ATTEMPTS = 12;

const RANK_SENSITIVE_PLAYER_DM_KINDS = new Set([
  "ENTER_TOP_10",
  "ENTER_TOP_3",
  "REACHED_NUMBER_1",
  "TOP_3_ORDER_CHANGED",
  "CLIMBED_IN_TOP_10",
  "SIGNIFICANT_TOP_MOVE"
]);

export interface LeaderboardTelegramProcessorDeps {
  readonly prisma: PrismaClient;
  readonly encryptionKey: string;
  readonly outbox: LeaderboardTelegramOutboxService;
  readonly client?: LeaderboardTelegramClient;
  readonly engagement?: EngagementService;
  readonly audit?: AuditService;
  readonly logger?: {
    warn: (obj: unknown, msg?: string) => void;
    info: (obj: unknown, msg?: string) => void;
    error: (obj: unknown, msg?: string) => void;
  };
}

/**
 * Processes durable leaderboard Telegram outbox jobs. Never logs bot tokens.
 */
export class LeaderboardTelegramProcessor {
  private readonly prisma: PrismaClient;
  private readonly encryptionKey: string;
  private readonly outbox: LeaderboardTelegramOutboxService;
  private readonly client: LeaderboardTelegramClient;
  private readonly engagement: EngagementService;
  private readonly audit: AuditService;
  private readonly logger: LeaderboardTelegramProcessorDeps["logger"];

  public constructor(deps: LeaderboardTelegramProcessorDeps) {
    this.prisma = deps.prisma;
    this.encryptionKey = deps.encryptionKey;
    this.outbox = deps.outbox;
    this.client = deps.client ?? new HttpLeaderboardTelegramClient();
    this.engagement = deps.engagement ?? new EngagementService(deps.prisma, deps.outbox);
    this.audit = deps.audit ?? new AuditService(deps.prisma);
    this.logger = deps.logger;
  }

  public async processJob(jobId: string, requeueDepth = 0): Promise<void> {
    // Atomic claim — duplicate BullMQ wakes for the same outbox row must not double-deliver.
    const claimed = await this.prisma.leaderboardTelegramOutbox.updateMany({
      where: {
        id: jobId,
        OR: [{ jobType: { not: "PUBLISH_TOP_GAMES_ANNOUNCEMENT" } }, { nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }],
        status: { in: [...CLAIMABLE_OUTBOX_STATUSES] }
      },
      data: {
        status: "DISPATCHING",
        attemptCount: { increment: 1 },
        nextAttemptAt: null
      }
    });
    if (claimed.count !== 1) {
      this.logger?.info(
        { outboxId: jobId, jobType: "claim_skipped" },
        "leaderboard.refresh.claim_skipped"
      );
      return;
    }

    const row = await this.prisma.leaderboardTelegramOutbox.findUnique({ where: { id: jobId } });
    if (!row) return;
    if (row.jobType === "VERIFY_MEMBERSHIP" || row.jobType === "RUN_ENGAGEMENT_DAILY_DRAW" || row.jobType === "ANNOUNCE_ENGAGEMENT_DAILY_DRAW") {
      await this.prisma.leaderboardTelegramOutbox.updateMany({
        where: { id: row.id, status: "DISPATCHING" },
        data: { status: "CANCELLED", cancelledAt: new Date() }
      });
      return;
    }

    const attempt = row.attemptCount;
    this.logger?.info(
      {
        outboxId: row.id,
        workspaceId: row.workspaceId,
        ownerCoadminUserId: row.ownerCoadminUserId,
        competitionId: row.competitionId,
        jobType: row.jobType,
        attempt
      },
      "leaderboard.refresh.claimed"
    );

    const integration = await this.prisma.leaderboardBotIntegration.findUnique({
      where: { ownerCoadminUserId: row.ownerCoadminUserId }
    });

    if (!integration || integration.disconnectedAt || integration.workspaceId !== row.workspaceId) {
      if (row.jobType === "PUBLISH_TOP_GAMES_ANNOUNCEMENT") return unavailableTopGames(this.prisma, row);
      await this.markCashoutDispatchUnavailable(row.jobType, row.payloadJson);
      await this.failPermanent(row.id, integration?.id ?? null, "INTEGRATION_MISSING", "Bot integration missing or disconnected");
      return;
    }

    if (row.jobType === "POST_RANK_ANNOUNCEMENT" && suppressChannelRankAnnouncements(integration.id)) {
      await this.prisma.leaderboardTelegramOutbox.updateMany({
        where: { id: row.id, status: "DISPATCHING" },
        data: { status: "CANCELLED", cancelledAt: new Date() }
      });
      return;
    }

    let token: string;
    try {
      token = decryptSecret(integration.encryptedBotToken as unknown as EncryptedSecret, this.encryptionKey);
    } catch {
      if (row.jobType === "PUBLISH_TOP_GAMES_ANNOUNCEMENT") return unavailableTopGames(this.prisma, row);
      await this.markCashoutDispatchUnavailable(row.jobType, row.payloadJson);
      await this.failPermanent(row.id, integration.id, "TOKEN_DECRYPT_FAILED", "Stored bot token could not be decrypted");
      return;
    }

    if (row.jobType === "PUBLISH_TOP_GAMES_ANNOUNCEMENT") {
      return dispatchTopGames(this.prisma, row, integration, this.client, token);
    }
    try {
      switch (row.jobType) {
        case "PUBLISH_CASHOUT_ANNOUNCEMENT":
          await this.publishCashoutAnnouncement(row.payloadJson, integration, token);
          break;
        case "REFRESH_PUBLIC_LEADERBOARD":
          this.logger?.info(
            {
              outboxId: row.id,
              workspaceId: row.workspaceId,
              ownerCoadminUserId: row.ownerCoadminUserId,
              competitionId: row.competitionId
            },
            "leaderboard.refresh.telegram_edit_started"
          );
          await this.processRefresh(row, integration, token);
          this.logger?.info(
            {
              outboxId: row.id,
              workspaceId: row.workspaceId,
              ownerCoadminUserId: row.ownerCoadminUserId,
              competitionId: row.competitionId
            },
            "leaderboard.refresh.telegram_edit_succeeded"
          );
          break;
        case "POST_PUBLIC_RESULTS":
          await this.processPostResults(row, integration, token);
          break;
        case "PUBLISH_FINAL_LEADERBOARD":
          await this.processPublishFinalLeaderboard(row, integration, token);
          break;
        case "PUBLISH_WINNERS_PICTURE":
          await this.processPublishWinnersPicture(row, integration, token);
          break;
        case "REMOVE_FINAL_LEADERBOARD_BUTTONS":
          await this.processRemoveFinalLeaderboardButtons(row, integration, token);
          break;
        case "POST_RANK_ANNOUNCEMENT":
          await this.processRankAnnouncement(row, integration, token);
          break;
        case "SEND_PLAYER_DM":
          await this.processPlayerDm(row, integration, token);
          break;
        case "SEND_FINAL_RESULT_DM":
          await this.processFinalResultDm(row, integration, token);
          break;
        case "PROCESS_BOT_UPDATE":
          // Updates are handled inline by the webhook/poller — no-op succeed.
          break;
        case "POST_ENGAGEMENT_POLL": {
          const pollId = pollIdFromOutboxPayload(row.payloadJson);
          if (!pollId) {
            await this.failPermanent(row.id, integration.id, "ENGAGEMENT_POLL_MISSING", "Engagement poll id missing");
            return;
          }
          await this.engagement.completePost(pollId, this.client, token);
          break;
        }
        case "POST_ENGAGEMENT_THOUGHT": {
          const thoughtPostId = thoughtPostIdFromOutboxPayload(row.payloadJson);
          if (!thoughtPostId) {
            await this.failPermanent(row.id, integration.id, "ENGAGEMENT_THOUGHT_MISSING", "Engagement thought post id missing");
            return;
          }
          await this.engagement.completeThoughtPost(thoughtPostId, this.client, token);
          break;
        }
        case "CLOSE_ENGAGEMENT_POLL": {
          const pollId = pollIdFromOutboxPayload(row.payloadJson);
          if (!pollId) {
            await this.failPermanent(row.id, integration.id, "ENGAGEMENT_POLL_MISSING", "Engagement poll id missing");
            return;
          }
          await this.engagement.completeClose(pollId, this.client, token);
          break;
        }
        case "ANNOUNCE_ENGAGEMENT_WINNERS": {
          const dailyResultId = dailyResultIdFromOutboxPayload(row.payloadJson);
          if (!dailyResultId) {
            await this.failPermanent(row.id, integration.id, "ENGAGEMENT_RESULT_MISSING", "Daily result id missing");
            return;
          }
          await this.engagement.completeAnnounce(dailyResultId, this.client, token);
          break;
        }
        default:
          await this.failPermanent(row.id, integration.id, "UNKNOWN_JOB_TYPE", `Unknown job type ${row.jobType}`);
          return;
      }

      await this.completeOrRequeue(row.id, row.jobType, requeueDepth);
    } catch (error) {
      await this.handleFailure(row.id, integration.id, row.jobType, attempt, error);
    }
  }

  /**
   * Mark SUCCEEDED only while still DISPATCHING.
   * If a scoring mutation dirtied the payload mid-flight, re-arm QUEUED and wake again
   * so the canonical board converges to the latest committed DB state.
   */
  private async markCashoutDispatchUnavailable(jobType: string, payload: unknown): Promise<void> {
    if (jobType !== "PUBLISH_CASHOUT_ANNOUNCEMENT" || !payload || typeof payload !== "object") return;
    const { announcementId, revision } = payload as Record<string, unknown>;
    if (typeof announcementId !== "string" || typeof revision !== "number") return;
    const where = { id: announcementId, revision };
    await this.prisma.cashoutAnnouncement.updateMany({ where: { ...where, status: "pending" }, data: { status: "failed" } });
    await this.prisma.cashoutAnnouncement.updateMany({ where: { ...where, status: "dispatching" }, data: { status: "unknown" } });
  }

  private async publishCashoutAnnouncement(
    payload: unknown,
    integration: { id: string; channelId: string | null; postingEnabled: boolean },
    token: string
  ): Promise<void> {
    if (!payload || typeof payload !== "object") return;
    const { announcementId, revision, operation } = payload as Record<string, unknown>;
    if (typeof announcementId !== "string" || typeof revision !== "number" ||
        (operation !== "send" && operation !== "edit" && operation !== "remove")) return;
    const row = await this.prisma.cashoutAnnouncement.findFirst({
      where: { id: announcementId, revision, integrationId: integration.id }
    });
    if (!row) return;
    const where = { id: row.id, revision };
    if (row.status === "dispatching") {
      await this.prisma.cashoutAnnouncement.updateMany({ where: { ...where, status: "dispatching" }, data: { status: "unknown" } });
      return;
    }
    if (row.status !== "pending") return;
    const settings = await this.prisma.cashoutAnnouncementSettings.findUnique({
      where: { integrationId_channelId: { integrationId: integration.id, channelId: row.channelId } }
    });
    if (!integration.postingEnabled || integration.channelId !== row.channelId ||
        process.env.PICASSO_PUBLICATION_APPROVED !== "true" ||
        (operation === "send" && (!row.verifier || !settings?.[row.source === "automatic" ? "automatic" : "manual"]))) {
      await this.prisma.cashoutAnnouncement.updateMany({ where: { ...where, status: "pending" }, data: { status: "held" } });
      return;
    }
    try {
      const bot = await this.client.getMe(token);
      const member = await this.client.getChatMember(token, row.channelId, bot.id);
      if (member.status !== "creator" && (member.status !== "administrator" ||
          (operation === "remove" ? !member.canDeleteMessages && !member.canPostMessages : operation === "edit" ? !member.canEditMessages && !member.canPostMessages : !member.canPostMessages))) {
        await this.prisma.cashoutAnnouncement.updateMany({ where: { ...where, status: "pending" }, data: { status: "failed" } });
        return;
      }
    } catch (error) {
      if (error instanceof LeaderboardTelegramApiError && error.permanent) {
        await this.prisma.cashoutAnnouncement.updateMany({ where: { ...where, status: "pending" }, data: { status: "failed" } });
        return;
      }
      throw error;
    }
    const [currentIntegration, currentSettings] = await Promise.all([
      this.prisma.leaderboardBotIntegration.findFirst({
        where: { id: integration.id, channelId: row.channelId, disconnectedAt: null, postingEnabled: true },
        select: { id: true }
      }),
      this.prisma.cashoutAnnouncementSettings.findUnique({
        where: { integrationId_channelId: { integrationId: integration.id, channelId: row.channelId } }
      })
    ]);
    if (!currentIntegration || (operation === "send" && !currentSettings?.[row.source === "automatic" ? "automatic" : "manual"])) {
      await this.prisma.cashoutAnnouncement.updateMany({ where: { ...where, status: "pending" }, data: { status: "held" } });
      return;
    }
    const claim = await this.prisma.cashoutAnnouncement.updateMany({ where: { ...where, status: "pending" }, data: { status: "dispatching" } });
    if (!claim.count) return;
    try {
      let messageId = row.telegramMessageId;
      const html = formatCashoutAnnouncement(row.gameName, row.amountCents);
      if (operation === "send") {
        messageId = String((await this.client.sendMessage(token, row.channelId, html, "HTML")).messageId);
        if (!/^[1-9]\d*$/.test(messageId)) throw new Error("Unconfirmed Telegram message ID");
      } else if (operation === "edit") {
        await this.client.editMessageText(token, row.channelId, Number(messageId), html, "HTML");
      } else if (!await this.client.deleteMessage(token, row.channelId, Number(messageId))) {
        throw new Error("Unconfirmed Telegram removal");
      }
      await this.prisma.cashoutAnnouncement.updateMany({
        where: { ...where, status: "dispatching" },
        data: { status: operation === "remove" ? "removed" : "published", telegramMessageId: messageId,
          publishedAt: row.publishedAt ?? new Date() }
      });
    } catch (error) {
      const rejected = error instanceof LeaderboardTelegramApiError && error.httpStatus >= 400 && error.httpStatus < 500;
      const rateLimited = rejected && error.httpStatus === 429;
      await this.prisma.cashoutAnnouncement.updateMany({
        where: { ...where, status: "dispatching" },
        data: { status: rateLimited ? "pending" : rejected ? "failed" : "unknown" }
      });
      if (rateLimited) throw error;
    }
  }

  private async completeOrRequeue(outboxId: string, jobType: string, requeueDepth = 0): Promise<void> {
    const latest = await this.prisma.leaderboardTelegramOutbox.findUnique({ where: { id: outboxId } });
    if (!latest || latest.status !== "DISPATCHING") return;

    if (jobType === "REFRESH_PUBLIC_LEADERBOARD" && isRefreshPayloadDirty(latest.payloadJson)) {
      await this.prisma.leaderboardTelegramOutbox.updateMany({
        where: { id: outboxId, status: "DISPATCHING" },
        data: {
          status: "QUEUED",
          payloadJson: clearRefreshDirty(latest.payloadJson) as Prisma.InputJsonValue,
          nextAttemptAt: null,
          lastErrorCode: null,
          lastErrorMessage: null,
          succeededAt: null
        }
      });
      this.logger?.info(
        {
          outboxId,
          workspaceId: latest.workspaceId,
          ownerCoadminUserId: latest.ownerCoadminUserId,
          competitionId: latest.competitionId
        },
        "leaderboard.refresh.requeued_dirty"
      );
      await this.outbox.wake(outboxId, 0);
      // Immediate second pass so rapid deposits converge without waiting on BullMQ.
      // Cap recursion; further dirties still wake BullMQ / maintenance for recovery.
      if (requeueDepth < 8) {
        await this.processJob(outboxId, requeueDepth + 1);
      }
      return;
    }

    await this.prisma.leaderboardTelegramOutbox.updateMany({
      where: { id: outboxId, status: "DISPATCHING" },
      data: {
        status: "SUCCEEDED",
        succeededAt: new Date(),
        lastErrorCode: null,
        lastErrorMessage: null,
        nextAttemptAt: null,
        payloadJson: clearRefreshDirty(latest.payloadJson) as Prisma.InputJsonValue
      }
    });
  }

  private async processRefresh(
    row: {
      id: string;
      workspaceId: string;
      ownerCoadminUserId: string;
      competitionId: string | null;
      payloadJson?: unknown;
    },
    integration: {
      id: string;
      postingEnabled: boolean;
      channelId: string | null;
      channelTitle?: string | null;
      persistentMessageId: string | null;
      persistentMessageCompetitionId: string | null;
      lastPublicTop10Json: unknown;
      botUsername: string | null;
      playTelegramUsername?: string | null;
    },
    token: string
  ): Promise<void> {
    if (!integration.postingEnabled) {
      this.logger?.info(
        { outboxId: row.id, ownerCoadminUserId: row.ownerCoadminUserId, jobType: "REFRESH_PUBLIC_LEADERBOARD" },
        "Leaderboard Telegram refresh skipped (posting disabled)"
      );
      return;
    }
    if (!integration.channelId || !row.competitionId) {
      throw permanentError("CHANNEL_OR_COMPETITION_MISSING", "Channel or competition missing for refresh");
    }

    const skipRankAnnouncements =
      row.payloadJson != null &&
      typeof row.payloadJson === "object" &&
      (row.payloadJson as { skipRankAnnouncements?: unknown }).skipRankAnnouncements === true;

    const competition = await this.prisma.leaderboardCompetition.findFirst({
      where: { id: row.competitionId, workspaceId: row.workspaceId, ownerCoadminUserId: row.ownerCoadminUserId },
      select: { status: true }
    });
    if (!competition) throw permanentError("COMPETITION_NOT_FOUND", "Competition not found for refresh");
    if (competition.status !== "ACTIVE" && competition.status !== "FROZEN") return;

    const frozen = competition.status === "FROZEN";
    const publish = () => publishPublicLeaderboardSnapshot({
      prisma: this.prisma,
      client: this.client,
      token,
      workspaceId: row.workspaceId,
      ownerCoadminUserId: row.ownerCoadminUserId,
      competitionId: row.competitionId!,
      integrationId: integration.id,
      channelId: integration.channelId!,
      botUsername: integration.botUsername,
      playTelegramUsername: integration.playTelegramUsername ?? null,
      brandName: integration.channelTitle ?? null,
      persistentMessageId: integration.persistentMessageId,
      persistentMessageCompetitionId: integration.persistentMessageCompetitionId,
      lastPublicTop10Json: integration.lastPublicTop10Json,
      mode: frozen ? "frozen" : "replace",
      ...(frozen ? { deliverArchive: (send: () => Promise<string>) =>
        this.publishArchive(row, integration, "FROZEN_LEADERBOARD", send)
      } : {}),
      skipRankAnnouncements,
      ...(this.logger ? { logger: this.logger } : {})
    });
    let published;
    try {
      published = await publish();
    } catch (error) {
      if (error instanceof Error && error.message === "COMPETITION_NOT_FOUND") {
        throw permanentError("COMPETITION_NOT_FOUND", "Competition not found for refresh");
      }
      throw error;
    }

    if (frozen) return;

    const suppressPublic = suppressChannelRankAnnouncements(integration.id);
    for (const event of published.announcements) {
      if (!suppressPublic) {
        await this.outbox.enqueueRankAnnouncement({
          workspaceId: row.workspaceId,
          ownerCoadminUserId: row.ownerCoadminUserId,
          competitionId: row.competitionId,
          crmContactId: event.crmContactId,
          fromRank: event.fromRank,
          toRank: event.toRank,
          displayName: event.displayName,
          reason: event.reason,
          kind: event.kind,
          ...(event.totalPoints != null ? { totalPoints: event.totalPoints } : {}),
          ...(event.pointsGained != null ? { pointsGained: event.pointsGained } : {}),
          ...(event.pointsBehindNext != null ? { pointsBehindNext: event.pointsBehindNext } : {})
        });
      }

      // Personal DMs must never fail the public refresh / scoring path.
      try {
        const linkModel = (this.prisma as { leaderboardBotPlayerLink?: { findFirst: Function } })
          .leaderboardBotPlayerLink;
        if (!linkModel) continue;
        const link = await linkModel.findFirst({
          where: {
            ownerCoadminUserId: row.ownerCoadminUserId,
            crmContactId: event.crmContactId,
            botIntegrationId: integration.id
          },
          select: { id: true }
        });
        const decision = decidePlayerNotification({
          competitionId: row.competitionId,
          crmContactId: event.crmContactId,
          kind: announcementKindToPlayerKind(event.kind),
          hasPlayerLink: link != null,
          ownerCoadminUserId: row.ownerCoadminUserId,
          botOwnerCoadminUserId: row.ownerCoadminUserId
        });
        if (decision.shouldNotify) {
          const standing = published.nextTop10.find((r) => r.crmContactId === event.crmContactId);
          await this.outbox.enqueuePlayerDm({
            workspaceId: row.workspaceId,
            ownerCoadminUserId: row.ownerCoadminUserId,
            competitionId: row.competitionId,
            crmContactId: event.crmContactId,
            kind: decision.kind,
            fromRank: event.fromRank,
            toRank: event.toRank,
            ...(standing?.totalPoints != null ? { totalPoints: standing.totalPoints } : {}),
            dedupeKey: decision.dedupeKey
          });
        }
      } catch (error) {
        this.logger?.warn(
          { err: error, crmContactId: event.crmContactId, competitionId: row.competitionId },
          "Leaderboard personal DM enqueue skipped"
        );
      }
    }

    if (published.recoveredFromFailedEdit) {
      await this.audit.record({
        workspaceId: row.workspaceId,
        actorId: null,
        action: "leaderboard.telegram.persistent_message_recovered",
        metadata: {
          ownerCoadminUserId: row.ownerCoadminUserId,
          competitionId: row.competitionId,
          messageId: published.messageId
        }
      });
    }
  }


  private async processPostResults(
    row: { id: string; workspaceId: string; ownerCoadminUserId: string; competitionId: string | null },
    integration: { id: string; postingEnabled: boolean; channelId: string | null },
    token: string
  ): Promise<void> {
    if (!integration.postingEnabled) {
      throw permanentError("POSTING_DISABLED", "Leaderboard Telegram posting is disabled");
    }
    if (!integration.channelId || !row.competitionId) {
      throw permanentError("CHANNEL_OR_COMPETITION_MISSING", "Channel or competition missing for results");
    }

    const competition = await this.prisma.leaderboardCompetition.findFirst({
      where: {
        id: row.competitionId,
        workspaceId: row.workspaceId,
        ownerCoadminUserId: row.ownerCoadminUserId,
        status: "FINALIZED"
      }
    });
    if (!competition) {
      throw permanentError("COMPETITION_NOT_FINALIZED", "Results require a FINALIZED competition");
    }

    const existing = await this.prisma.leaderboardTelegramArtifact.findUnique({
      where: { competitionId_artifactType: { competitionId: competition.id, artifactType: "PUBLIC_RESULTS" } }
    });
    if (existing?.status === "SENT" && existing.messageId && existing.chatId) return;
    if (existing) {
      throw permanentError(
        "DELIVERY_AMBIGUOUS",
        "A public-results delivery was reserved but no Telegram acknowledgement was persisted"
      );
    }

    const payouts = await this.prisma.giveawayPayout.findMany({
      where: { competitionId: competition.id, ownerCoadminUserId: row.ownerCoadminUserId },
      orderBy: { prizeRank: "asc" },
      include: {
        crmContact: {
          select: PUBLIC_LEADERBOARD_CONTACT_IDENTITY_SELECT
        }
      }
    });

    const text = formatPublicResultsMessage({
      prizePoolCents: competition.prizePoolCents,
      winners: await Promise.all(
        payouts.map(async (p) => ({
          prizeRank: p.prizeRank as 1 | 2 | 3,
          displayName: await resolveAndHealPublicLeaderboardDisplayName({
            prisma: this.prisma,
            crmContactId: p.crmContactId,
            contact: p.crmContact,
            ...(this.logger ? { logger: this.logger } : {})
          }),
          payoutCents: p.payoutCents
        }))
      )
    });

    await this.publishArchive(row, integration, "PUBLIC_RESULTS", async () =>
      String((await this.client.sendMessage(token, integration.channelId!, text)).messageId)
    );
  }

  private async publishArchive(
    row: { workspaceId: string; ownerCoadminUserId: string; competitionId: string | null },
    integration: { id: string; channelId: string | null },
    artifactType: LeaderboardTelegramArtifactType,
    send: () => Promise<string>
  ): Promise<string> {
    const { competitionId } = row;
    const { channelId } = integration;
    if (!competitionId || !channelId) {
      throw permanentError("CHANNEL_OR_COMPETITION_MISSING", "Channel or competition missing for archive");
    }
    const artifacts = this.prisma.leaderboardTelegramArtifact;
    const existing = await artifacts.findUnique({
      where: { competitionId_artifactType: { competitionId, artifactType } }
    });
    if (existing?.messageId) return existing.messageId;
    if (existing) {
      throw permanentError("DELIVERY_AMBIGUOUS", `${artifactType} has a reservation without a Telegram acknowledgement`);
    }
    const reservation = await artifacts.create({
      data: {
        workspaceId: row.workspaceId,
        ownerCoadminUserId: row.ownerCoadminUserId,
        competitionId,
        botIntegrationId: integration.id,
        artifactType,
        status: "RESERVED",
        chatId: channelId
      }
    });

    let messageId: string;
    try {
      messageId = await send();
    } catch (error) {
      if (error instanceof LeaderboardTelegramApiError && error.httpStatus !== 0) {
        await artifacts.deleteMany({ where: { id: reservation.id, status: "RESERVED", messageId: null } });
        throw error;
      }
      throw permanentError("DELIVERY_AMBIGUOUS", `Telegram delivery for ${artifactType} requires reconciliation`);
    }
    const sentAt = new Date();
    await artifacts.update({
      where: { id: reservation.id },
      data: {
        status: "SENT",
        messageId,
        sentAt,
        ...(artifactType === "FINAL_LEADERBOARD" ? { buttonsRemovedAt: sentAt } : {})
      }
    });
    await this.prisma.leaderboardBotIntegration.update({
      where: { id: integration.id },
      data: { lastSuccessfulPostAt: sentAt, lastError: null }
    });
    return messageId;
  }

  private async processPublishFinalLeaderboard(
    row: { id: string; workspaceId: string; ownerCoadminUserId: string; competitionId: string | null },
    integration: {
      id: string;
      postingEnabled: boolean;
      channelId: string | null;
      channelTitle?: string | null;
      persistentMessageId: string | null;
      persistentMessageCompetitionId: string | null;
      lastPublicTop10Json: unknown;
      botUsername: string | null;
      playTelegramUsername?: string | null;
    },
    token: string
  ): Promise<void> {
    if (!integration.postingEnabled) {
      throw permanentError("POSTING_DISABLED", "Leaderboard Telegram posting is disabled");
    }
    if (!integration.channelId || !row.competitionId) {
      throw permanentError("CHANNEL_OR_COMPETITION_MISSING", "Channel or competition missing for final leaderboard");
    }
    await publishPublicLeaderboardSnapshot({
      prisma: this.prisma,
      client: this.client,
      token,
      workspaceId: row.workspaceId,
      ownerCoadminUserId: row.ownerCoadminUserId,
      competitionId: row.competitionId,
      integrationId: integration.id,
      channelId: integration.channelId,
      botUsername: integration.botUsername,
      playTelegramUsername: integration.playTelegramUsername ?? null,
      brandName: integration.channelTitle ?? null,
      persistentMessageId: integration.persistentMessageId,
      persistentMessageCompetitionId: integration.persistentMessageCompetitionId,
      lastPublicTop10Json: integration.lastPublicTop10Json,
      mode: "archive",
      deliverArchive: (send) => this.publishArchive(row, integration, "FINAL_LEADERBOARD", send),
      skipRankAnnouncements: true,
      ...(this.logger ? { logger: this.logger } : {})
    });
  }

  private async processPublishWinnersPicture(
    row: { id: string; workspaceId: string; ownerCoadminUserId: string; competitionId: string | null },
    integration: { id: string; postingEnabled: boolean; channelId: string | null; channelTitle?: string | null },
    token: string
  ): Promise<void> {
    if (!integration.postingEnabled) {
      throw permanentError("POSTING_DISABLED", "Leaderboard Telegram posting is disabled");
    }
    if (!integration.channelId || !row.competitionId) {
      throw permanentError("CHANNEL_OR_COMPETITION_MISSING", "Channel or competition missing for winners picture");
    }
    const existing = await this.prisma.leaderboardTelegramArtifact.findUnique({
      where: {
        competitionId_artifactType: {
          competitionId: row.competitionId,
          artifactType: "WINNERS_PICTURE"
        }
      }
    });
    if (existing?.messageId && existing.chatId) return;

    const competition = await this.prisma.leaderboardCompetition.findFirst({
      where: {
        id: row.competitionId,
        workspaceId: row.workspaceId,
        ownerCoadminUserId: row.ownerCoadminUserId,
        status: "FINALIZED"
      }
    });
    if (!competition) throw permanentError("COMPETITION_NOT_FINALIZED", "Winners picture requires finalized competition");
    const settings = await this.prisma.leaderboardSettings.findUnique({
      where: { ownerCoadminUserId: row.ownerCoadminUserId }
    });
    const payouts = await this.prisma.giveawayPayout.findMany({
      where: { competitionId: row.competitionId, ownerCoadminUserId: row.ownerCoadminUserId },
      orderBy: { prizeRank: "asc" },
      include: {
        crmContact: {
          select: PUBLIC_LEADERBOARD_CONTACT_IDENTITY_SELECT
        }
      }
    });
    const bonusAward = await this.prisma.leaderboardBonusAward.findUnique({
      where: { competitionId: row.competitionId },
      include: { crmContact: { select: PUBLIC_LEADERBOARD_CONTACT_IDENTITY_SELECT } }
    });
    const competitionName = `Biweekly Leaderboard #${competition.sequence}`;
    const png = await renderWinnersPictureCard({
      competitionName,
      brandName: integration.channelTitle ?? "SAYU GAMING HUB",
      startsAt: competition.startsAt,
      endsAt: competition.endsAt,
      timezone: settings?.timezone ?? "America/Chicago",
      prizePoolCents: competition.prizePoolCents,
      winners: await Promise.all(
        payouts.map(async (p) => ({
          prizeRank: p.prizeRank as 1 | 2 | 3,
          displayName: await resolveAndHealPublicLeaderboardDisplayName({
            prisma: this.prisma,
            crmContactId: p.crmContactId,
            contact: p.crmContact,
            ...(this.logger ? { logger: this.logger } : {})
          }),
          payoutCents: p.payoutCents
        }))
      ),
      bonusWinner: bonusAward
        ? {
            displayName: await resolveAndHealPublicLeaderboardDisplayName({
              prisma: this.prisma,
              crmContactId: bonusAward.crmContactId,
              contact: bonusAward.crmContact,
              ...(this.logger ? { logger: this.logger } : {})
            }),
            leaderboardRank: bonusAward.leaderboardRank,
            rewardAmountCents: bonusAward.rewardAmountCents
          }
        : null
    });
    await this.publishArchive(row, integration, "WINNERS_PICTURE", async () =>
      String((await this.client.sendPhoto(token, integration.channelId!, png, {
        filename: "competition-winners.png",
        caption: `${competitionName} · Final results`
      })).messageId)
    );
  }

  private async processRemoveFinalLeaderboardButtons(
    row: {
      id: string;
      workspaceId: string;
      ownerCoadminUserId: string;
      competitionId: string | null;
      payloadJson?: unknown;
    },
    integration: { id: string; postingEnabled: boolean; channelId: string | null; persistentMessageId?: string | null },
    token: string
  ): Promise<void> {
    if (!integration.postingEnabled) return;
    if (!row.competitionId) throw permanentError("COMPETITION_MISSING", "Competition missing for first deposit transition");
    const payload = (row.payloadJson ?? {}) as { previousCompetitionId?: string };
    if (!payload.previousCompetitionId) {
      throw permanentError("PREVIOUS_COMPETITION_MISSING", "Previous competition missing for first deposit transition");
    }
    const artifact = await this.prisma.leaderboardTelegramArtifact.findUnique({
      where: {
        competitionId_artifactType: {
          competitionId: payload.previousCompetitionId,
          artifactType: "FINAL_LEADERBOARD"
        }
      }
    });
    if (!artifact?.chatId || !artifact.messageId) {
      throw permanentError("FINAL_LEADERBOARD_ARTIFACT_MISSING", "Final leaderboard artifact missing");
    }
    if (!artifact.buttonsRemovedAt) {
      if (!this.client.editMessageReplyMarkup) {
        throw permanentError("EDIT_REPLY_MARKUP_UNAVAILABLE", "Telegram client cannot remove final leaderboard buttons");
      }
      try {
        await this.client.editMessageReplyMarkup(token, artifact.chatId, Number(artifact.messageId), {
          inline_keyboard: []
        });
      } catch (error) {
        // The old/final message is gone, already edited, or otherwise unreachable
        // (e.g. "message to edit not found") — there is nothing left to remove.
        // Treat this as done rather than retrying up to MAX_ATTEMPTS: retrying can
        // never make a deleted message reappear, and blocking here previously
        // starved the CURRENT competition's leaderboard refresh below.
        if (!isMessageEditRecoverable(error)) throw error;
      }
      await this.prisma.leaderboardTelegramArtifact.update({
        where: { id: artifact.id },
        data: { status: "BUTTONS_REMOVED", buttonsRemovedAt: new Date() }
      });
    }
    await this.prisma.leaderboardBotIntegration.updateMany({
      where: { id: integration.id, persistentMessageId: artifact.messageId },
      data: { persistentMessageId: null, persistentMessageCompetitionId: null }
    });
    const refreshId = await this.outbox.enqueueRefresh(
      row.workspaceId,
      row.ownerCoadminUserId,
      row.competitionId
    );
    await this.processJob(refreshId);
  }

  private async processRankAnnouncement(
    row: {
      id: string;
      workspaceId: string;
      ownerCoadminUserId: string;
      competitionId: string | null;
      payloadJson: unknown;
    },
    integration: { id: string; postingEnabled: boolean; channelId: string | null },
    token: string
  ): Promise<void> {
    if (!integration.postingEnabled || !integration.channelId) return;
    const payload = (row.payloadJson ?? {}) as {
      crmContactId?: string;
      displayName?: string;
      fromRank?: number | null;
      toRank?: number;
      reason?: string;
      kind?: string;
      totalPoints?: number | null;
      pointsGained?: number | null;
      pointsBehindNext?: number | null;
    };
    if (!payload.crmContactId || !row.competitionId || !payload.displayName) {
      this.logger?.info(
        { outboxId: row.id, competitionId: row.competitionId, ownerCoadminUserId: row.ownerCoadminUserId },
        "leaderboard.rank_announcement.skipped_invalid_payload"
      );
      return;
    }

    const current = await this.resolveCurrentRankAnnouncement({
      workspaceId: row.workspaceId,
      ownerCoadminUserId: row.ownerCoadminUserId,
      competitionId: row.competitionId,
      crmContactId: payload.crmContactId,
      displayName: payload.displayName,
      fromRank: payload.fromRank ?? null
    });
    if (!current) {
      this.logger?.info(
        {
          outboxId: row.id,
          workspaceId: row.workspaceId,
          ownerCoadminUserId: row.ownerCoadminUserId,
          competitionId: row.competitionId,
          crmContactId: payload.crmContactId,
          snapshotFromRank: payload.fromRank ?? null,
          snapshotToRank: payload.toRank ?? null,
          decision: "SKIPPED",
          skipReason: "not_active_top10_or_zero_points"
        },
        "leaderboard.rank_announcement.skipped_obsolete"
      );
      return;
    }

    this.logger?.info(
      {
        outboxId: row.id,
        workspaceId: row.workspaceId,
        ownerCoadminUserId: row.ownerCoadminUserId,
        competitionId: row.competitionId,
        crmContactId: payload.crmContactId,
        snapshotFromRank: payload.fromRank ?? null,
        snapshotToRank: payload.toRank ?? null,
        sendTimeRank: current.rank,
        sendTimePoints: current.totalPoints,
        kind: payload.kind ?? null,
        decision: "SENT"
      },
      "leaderboard.rank_announcement.sent"
    );
    await this.client.sendMessage(token, integration.channelId, current.text);
    await this.prisma.leaderboardBotIntegration.update({
      where: { id: integration.id },
      data: { lastSuccessfulPostAt: new Date(), lastError: null }
    });
  }

  private async resolveCurrentRankAnnouncement(input: {
    readonly workspaceId: string;
    readonly ownerCoadminUserId: string;
    readonly competitionId: string;
    readonly crmContactId: string;
    readonly displayName: string;
    readonly fromRank: number | null;
  }): Promise<{
    readonly text: string;
    readonly rank: number;
    readonly totalPoints: number;
    readonly pointsBehindNext: number | null;
  } | null> {
    const current = await this.loadScopedRankedStanding({
      workspaceId: input.workspaceId,
      ownerCoadminUserId: input.ownerCoadminUserId,
      competitionId: input.competitionId,
      crmContactId: input.crmContactId,
      requireActive: true
    });
    if (!current || current.rank < 1 || current.rank > 10 || current.totalPoints <= 0) return null;

    const provenFromRank =
      input.fromRank != null && input.fromRank > current.rank ? input.fromRank : null;
    const displayName = await this.resolvePublicLeaderboardDisplayNameForContact(
      input.crmContactId,
      input.displayName
    );
    return {
      text: formatCurrentStateRankAnnouncement({
        displayName,
        rank: current.rank,
        totalPoints: current.totalPoints,
        pointsBehindNext: current.rank === 1 ? null : current.pointsBehindNext,
        fromRank: provenFromRank
      }),
      rank: current.rank,
      totalPoints: current.totalPoints,
      pointsBehindNext: current.rank === 1 ? null : current.pointsBehindNext
    };
  }

  private async loadScopedRankedStanding(input: {
    readonly workspaceId: string;
    readonly ownerCoadminUserId: string;
    readonly competitionId: string;
    readonly crmContactId: string;
    readonly requireActive: boolean;
  }): Promise<{
    readonly rank: number;
    readonly totalPoints: number;
    readonly pointsBehindNext: number | null;
  } | null> {
    const competition = await this.prisma.leaderboardCompetition.findFirst({
      where: {
        id: input.competitionId,
        workspaceId: input.workspaceId,
        ownerCoadminUserId: input.ownerCoadminUserId,
        ...(input.requireActive ? { status: "ACTIVE" } : {})
      }
    });
    if (!competition) return null;

    const standings = await this.prisma.leaderboardStanding.findMany({
      where: {
        competitionId: input.competitionId,
        workspaceId: input.workspaceId,
        ownerCoadminUserId: input.ownerCoadminUserId
      }
    });
    const ranked = withRanks(
      standings.map((s) => ({
        crmContactId: s.crmContactId,
        totalPoints: s.totalPoints,
        pointsReachedAt: s.pointsReachedAt
      }))
    );
    const current = ranked.find((r) => r.crmContactId === input.crmContactId);
    if (!current) return null;

    const above = current.rank > 1 ? ranked.find((r) => r.rank === current.rank - 1) : null;
    const pointsBehindNext =
      above && Number.isFinite(above.totalPoints)
        ? Math.max(0, above.totalPoints - current.totalPoints)
        : null;
    return {
      rank: current.rank,
      totalPoints: current.totalPoints,
      pointsBehindNext
    };
  }

  private async resolvePublicLeaderboardDisplayNameForContact(
    crmContactId: string,
    fallbackDisplayName: string
  ): Promise<string> {
    try {
      const contact = await this.prisma.crmContact.findUnique({
        where: { id: crmContactId },
        select: PUBLIC_LEADERBOARD_CONTACT_IDENTITY_SELECT
      });
      if (!contact) return toPublicLeaderboardDisplayName(fallbackDisplayName);
      return await resolveAndHealPublicLeaderboardDisplayName({
        prisma: this.prisma,
        crmContactId,
        contact,
        ...(this.logger ? { logger: this.logger } : {})
      });
    } catch {
      return toPublicLeaderboardDisplayName(fallbackDisplayName);
    }
  }

  private async processPlayerDm(
    row: {
      id: string;
      workspaceId: string;
      ownerCoadminUserId: string;
      competitionId: string | null;
      payloadJson: unknown;
    },
    integration: { id: string; ownerCoadminUserId: string },
    token: string
  ): Promise<void> {
    const payload = (row.payloadJson ?? {}) as {
      crmContactId?: string;
      kind?: string;
      fromRank?: number | null;
      toRank?: number;
      totalPoints?: number | null;
      text?: string | null;
    };
    if (!payload.crmContactId || !payload.kind) {
      throw permanentError("PLAYER_DM_PAYLOAD_INVALID", "Player DM payload incomplete");
    }

    const link = await this.prisma.leaderboardBotPlayerLink.findFirst({
      where: {
        botIntegrationId: integration.id,
        ownerCoadminUserId: row.ownerCoadminUserId,
        crmContactId: payload.crmContactId
      }
    });
    if (!link) return;
    if (integration.ownerCoadminUserId !== row.ownerCoadminUserId) return;

    const rankSensitive = RANK_SENSITIVE_PLAYER_DM_KINDS.has(payload.kind);
    let text = rankSensitive ? "" : payload.text?.trim() || "";
    if (!text && rankSensitive && row.competitionId) {
      const current = await this.loadScopedRankedStanding({
        workspaceId: row.workspaceId,
        ownerCoadminUserId: row.ownerCoadminUserId,
        competitionId: row.competitionId,
        crmContactId: payload.crmContactId,
        requireActive: false
      });
      if (current && current.totalPoints > 0 && current.rank > 0) {
        const provenFromRank =
          payload.fromRank != null && payload.fromRank > current.rank ? payload.fromRank : current.rank;
        text = formatPersonalAnnouncementDm({
          kind: current.rank === 1 ? "REACHED_NUMBER_1" : payload.kind,
          fromRank: provenFromRank,
          toRank: current.rank,
          totalPoints: current.totalPoints
        });
      } else {
        text = formatPersonalAnnouncementDm({
          kind: payload.kind,
          fromRank: 0,
          toRank: 0
        });
      }
    } else if (!text) {
      text = formatPersonalAnnouncementDm({
        kind: payload.kind,
        fromRank: payload.fromRank ?? null,
        toRank: payload.toRank ?? 0,
        ...(payload.totalPoints != null ? { totalPoints: payload.totalPoints } : {})
      });
    }

    await this.client.sendMessage(token, link.telegramUserId, text);
  }

  private async processFinalResultDm(
    row: {
      id: string;
      workspaceId: string;
      ownerCoadminUserId: string;
      competitionId: string | null;
      payloadJson: unknown;
    },
    integration: { id: string; ownerCoadminUserId: string },
    token: string
  ): Promise<void> {
    const payload = (row.payloadJson ?? {}) as { crmContactId?: string };
    if (!payload.crmContactId || !row.competitionId) {
      throw permanentError("FINAL_DM_PAYLOAD_INVALID", "Final result DM payload incomplete");
    }
    if (integration.ownerCoadminUserId !== row.ownerCoadminUserId) return;

    const link = await this.prisma.leaderboardBotPlayerLink.findFirst({
      where: {
        botIntegrationId: integration.id,
        ownerCoadminUserId: row.ownerCoadminUserId,
        crmContactId: payload.crmContactId
      }
    });
    if (!link) return;

    const competition = await this.prisma.leaderboardCompetition.findFirst({
      where: {
        id: row.competitionId,
        workspaceId: row.workspaceId,
        ownerCoadminUserId: row.ownerCoadminUserId,
        status: "FINALIZED"
      }
    });
    if (!competition) {
      throw permanentError("COMPETITION_NOT_FINALIZED", "Final DMs require FINALIZED competition");
    }

    const candidate = await this.prisma.giveawayEligibilityCandidate.findFirst({
      where: {
        competitionId: competition.id,
        ownerCoadminUserId: row.ownerCoadminUserId,
        crmContactId: payload.crmContactId
      }
    });
    const payout = await this.prisma.giveawayPayout.findFirst({
      where: {
        competitionId: competition.id,
        ownerCoadminUserId: row.ownerCoadminUserId,
        crmContactId: payload.crmContactId
      }
    });
    const standing = await this.prisma.leaderboardStanding.findFirst({
      where: {
        competitionId: competition.id,
        ownerCoadminUserId: row.ownerCoadminUserId,
        crmContactId: payload.crmContactId
      }
    });

    const text = formatPersonalFinalResultMessage({
      leaderboardRank: candidate?.leaderboardRank ?? payout?.leaderboardRank ?? 0,
      totalPoints: standing?.totalPoints ?? payout?.points ?? 0,
      prizeRank: payout?.prizeRank ?? null,
      payoutCents: payout?.payoutCents ?? null,
      membershipStatus: candidate && !isLeaderboardPrizeEligible(candidate) ? "NOT_ELIGIBLE" : "ELIGIBLE",
      ineligibilityReason: candidate?.ineligibilityReason ?? null,
      prizePoolCents: competition.prizePoolCents
    });

    await this.client.sendMessage(token, link.telegramUserId, text);
  }

  private async handleFailure(
    outboxId: string,
    integrationId: string,
    jobType: LeaderboardTelegramJobType,
    attempt: number,
    error: unknown
  ): Promise<void> {
    const apiError = error instanceof LeaderboardTelegramApiError ? error : null;
    const permanent =
      (error as { permanent?: boolean } | null)?.permanent === true ||
      (apiError?.permanent ?? false);
    const code = apiError
      ? String(apiError.telegramErrorCode ?? apiError.httpStatus)
      : ((error as { code?: string } | null)?.code ?? "TELEGRAM_JOB_FAILED");
    const message = jobType === "PUBLISH_CASHOUT_ANNOUNCEMENT" ? "Cash-out delivery could not complete" : apiError
      ? apiError.description
      : error instanceof Error
        ? error.message
        : "Telegram job failed";

    const permanentPublication = jobType === "POST_PUBLIC_RESULTS" ||
      jobType === "PUBLISH_FINAL_LEADERBOARD" || jobType === "PUBLISH_WINNERS_PICTURE" || jobType === "PUBLISH_CASHOUT_ANNOUNCEMENT";
    if (permanent || (!permanentPublication && attempt >= MAX_ATTEMPTS)) {
      await this.failPermanent(outboxId, integrationId, truncate(code, 120), truncate(message, 500));
      return;
    }

    const retryAfterSeconds = apiError?.retryAfterSeconds;
    const maxBackoffSeconds = permanentPublication ? 600 : 60;
    const backoffMs = (retryAfterSeconds ?? Math.min(maxBackoffSeconds, 2 ** Math.min(attempt, 10))) * 1000;
    const nextAttemptAt = new Date(Date.now() + backoffMs);

    await this.prisma.leaderboardTelegramOutbox.update({
      where: { id: outboxId },
      data: {
        status: "RETRY_SCHEDULED",
        nextAttemptAt,
        lastErrorCode: truncate(code, 120),
        lastErrorMessage: truncate(message, 500),
        failedAt: new Date()
      }
    });
    await this.prisma.leaderboardBotIntegration.update({
      where: { id: integrationId },
      data: { lastError: truncate(message, 500) }
    });
    this.logger?.warn(
      { outboxId, integrationId, code, attempt, nextAttemptAt },
      "leaderboard.refresh.retry_scheduled"
    );
    await this.outbox.wake(outboxId, backoffMs);
  }

  private async failPermanent(
    outboxId: string,
    integrationId: string | null,
    code: string,
    message: string
  ): Promise<void> {
    await this.prisma.leaderboardTelegramOutbox.update({
      where: { id: outboxId },
      data: {
        status: "FAILED",
        failedAt: new Date(),
        nextAttemptAt: null,
        lastErrorCode: truncate(code, 120),
        lastErrorMessage: truncate(message, 500)
      }
    });
    if (integrationId) {
      await this.prisma.leaderboardBotIntegration.update({
        where: { id: integrationId },
        data: { lastError: truncate(message, 500) }
      });
    }
    this.logger?.warn(
      { outboxId, integrationId, code },
      "Leaderboard Telegram job failed permanently"
    );
  }
}

function isMessageEditRecoverable(error: unknown): boolean {
  if (!(error instanceof LeaderboardTelegramApiError)) return false;
  const d = error.description.toLowerCase();
  return (
    d.includes("message to edit not found") ||
    d.includes("message can't be edited") ||
    d.includes("message is not modified") ||
    d.includes("message_id_invalid")
  );
}

function permanentError(code: string, message: string): Error & { permanent: boolean; code: string } {
  const err = new Error(message) as Error & { permanent: boolean; code: string };
  err.permanent = true;
  err.code = code;
  return err;
}


function truncate(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

function suppressChannelRankAnnouncements(integrationId: string): boolean {
  return process.env.ATLAS_SUPPRESS_RANK_ANNOUNCEMENTS_INTEGRATION_ID === integrationId;
}
