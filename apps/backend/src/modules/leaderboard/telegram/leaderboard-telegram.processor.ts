import type { Prisma, PrismaClient } from "@prisma/client";
import {
  decryptSecret,
  type EncryptedSecret
} from "@atlas/shared/session-encryption";
import { AuditService } from "../../audit/audit.service";
import { PrismaLeaderboardService } from "../leaderboard.prisma-service";
import {
  EngagementService,
  chicagoDateFromOutboxPayload,
  dailyResultIdFromOutboxPayload,
  drawIdFromOutboxPayload,
  pollIdFromOutboxPayload,
  thoughtPostIdFromOutboxPayload
} from "../../engagement/engagement.service";
import {
  HttpLeaderboardTelegramClient,
  LeaderboardTelegramApiError,
  type LeaderboardTelegramClient
} from "./leaderboard-telegram.client";
import { mapTelegramChatMemberStatus } from "./membership-status";
import { planMembershipVerification } from "./membership-verify-plan";
import type { LeaderboardTelegramOutboxService } from "./leaderboard-telegram.outbox";
import {
  CLAIMABLE_OUTBOX_STATUSES,
  clearRefreshDirty,
  isRefreshPayloadDirty
} from "./leaderboard-telegram.outbox";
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

const MAX_VERIFY_CANDIDATES = 20;
const VERIFY_CONCURRENCY = 3;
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
  readonly domain?: PrismaLeaderboardService;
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
  private readonly domain: PrismaLeaderboardService;
  private readonly engagement: EngagementService;
  private readonly audit: AuditService;
  private readonly logger: LeaderboardTelegramProcessorDeps["logger"];

  public constructor(deps: LeaderboardTelegramProcessorDeps) {
    this.prisma = deps.prisma;
    this.encryptionKey = deps.encryptionKey;
    this.outbox = deps.outbox;
    this.client = deps.client ?? new HttpLeaderboardTelegramClient();
    this.domain = deps.domain ?? new PrismaLeaderboardService(deps.prisma);
    this.engagement = deps.engagement ?? new EngagementService(deps.prisma, deps.outbox);
    this.audit = deps.audit ?? new AuditService(deps.prisma);
    this.logger = deps.logger;
  }

  public async processJob(jobId: string, requeueDepth = 0): Promise<void> {
    // Atomic claim — duplicate BullMQ wakes for the same outbox row must not double-deliver.
    const claimed = await this.prisma.leaderboardTelegramOutbox.updateMany({
      where: {
        id: jobId,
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
      await this.failPermanent(row.id, integration?.id ?? null, "INTEGRATION_MISSING", "Bot integration missing or disconnected");
      return;
    }

    let token: string;
    try {
      token = decryptSecret(integration.encryptedBotToken as unknown as EncryptedSecret, this.encryptionKey);
    } catch {
      await this.failPermanent(row.id, integration.id, "TOKEN_DECRYPT_FAILED", "Stored bot token could not be decrypted");
      return;
    }

    try {
      switch (row.jobType) {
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
        case "VERIFY_MEMBERSHIP":
          await this.processVerifyMembership(row, integration, token);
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
        case "RUN_ENGAGEMENT_DAILY_DRAW": {
          const chicagoDate = chicagoDateFromOutboxPayload(row.payloadJson);
          if (!chicagoDate) {
            await this.failPermanent(row.id, integration.id, "ENGAGEMENT_DRAW_DATE_MISSING", "Daily draw Chicago date missing");
            return;
          }
          await this.engagement.completeDailyDraw({
            ownerCoadminUserId: integration.ownerCoadminUserId,
            chicagoDate,
            client: this.client,
            token
          });
          break;
        }
        case "ANNOUNCE_ENGAGEMENT_DAILY_DRAW": {
          const drawId = drawIdFromOutboxPayload(row.payloadJson);
          if (!drawId) {
            await this.failPermanent(row.id, integration.id, "ENGAGEMENT_DRAW_MISSING", "Daily draw id missing");
            return;
          }
          await this.engagement.completeDailyDrawAnnounce(drawId, this.client, token);
          break;
        }
        default:
          await this.failPermanent(row.id, integration.id, "UNKNOWN_JOB_TYPE", `Unknown job type ${row.jobType}`);
          return;
      }

      await this.completeOrRequeue(row.id, row.jobType, requeueDepth);
    } catch (error) {
      await this.handleFailure(row.id, integration.id, attempt, error, {
        jobType: row.jobType,
        workspaceId: row.workspaceId,
        ownerCoadminUserId: row.ownerCoadminUserId,
        competitionId: row.competitionId
      });
    }
  }

  /**
   * Mark SUCCEEDED only while still DISPATCHING.
   * If a scoring mutation dirtied the payload mid-flight, re-arm QUEUED and wake again
   * so the canonical board converges to the latest committed DB state.
   */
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

    let published;
    try {
      published = await publishPublicLeaderboardSnapshot({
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
        mode: "replace",
        skipRankAnnouncements,
        ...(this.logger ? { logger: this.logger } : {})
      });
    } catch (error) {
      if (error instanceof Error && error.message === "COMPETITION_NOT_FOUND") {
        throw permanentError("COMPETITION_NOT_FOUND", "Competition not found for refresh");
      }
      throw error;
    }

    for (const event of published.announcements) {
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


  private async processVerifyMembership(
    row: { id: string; workspaceId: string; ownerCoadminUserId: string; competitionId: string | null },
    integration: { id: string; channelId: string | null },
    token: string
  ): Promise<void> {
    if (!integration.channelId || !row.competitionId) {
      throw permanentError("CHANNEL_OR_COMPETITION_MISSING", "Channel or competition missing for membership verify");
    }

    const competition = await this.prisma.leaderboardCompetition.findFirst({
      where: {
        id: row.competitionId,
        workspaceId: row.workspaceId,
        ownerCoadminUserId: row.ownerCoadminUserId,
        status: { in: ["FROZEN", "FINALIZED"] }
      }
    });
    if (!competition) {
      throw permanentError("COMPETITION_NOT_FROZEN", "Competition is not frozen for membership verify");
    }
    if (competition.status === "FINALIZED" && competition.bonusDrawStatus !== "PENDING") {
      return;
    }

    // One check per candidate per job. Unresolved players are retried by the
    // outbox backoff, not by an immediate tight loop against Telegram.
    const checkedThisJob = new Set<string>();
    let verified = 0;
    let latestPlan = planMembershipVerification([]);
    while (verified < MAX_VERIFY_CANDIDATES) {
      const candidates = await this.prisma.giveawayEligibilityCandidate.findMany({
        where: { competitionId: competition.id, ownerCoadminUserId: row.ownerCoadminUserId },
        orderBy: { leaderboardRank: "asc" }
      });
      latestPlan = planMembershipVerification(candidates);
      const pending = latestPlan.toVerify.filter((candidate) => !checkedThisJob.has(candidate.crmContactId));
      if (latestPlan.resolved || pending.length === 0) break;

      const batch = pending.slice(0, Math.min(VERIFY_CONCURRENCY, MAX_VERIFY_CANDIDATES - verified));
      await Promise.all(
        batch.map((candidate) =>
          this.verifyOneCandidate({
            workspaceId: row.workspaceId,
            ownerCoadminUserId: row.ownerCoadminUserId,
            competitionId: competition.id,
            candidateId: candidate.crmContactId,
            integrationId: integration.id,
            channelId: integration.channelId!,
            token
          })
        )
      );
      for (const candidate of batch) checkedThisJob.add(candidate.crmContactId);
      verified += batch.length;
      if (batch.length === 0) break;
    }

    const candidates = await this.prisma.giveawayEligibilityCandidate.findMany({
      where: { competitionId: competition.id, ownerCoadminUserId: row.ownerCoadminUserId },
      orderBy: { leaderboardRank: "asc" }
    });
    latestPlan = planMembershipVerification(candidates);

    await this.prisma.leaderboardBotIntegration.update({
      where: { id: integration.id },
      data: { lastMembershipCheckAt: new Date() }
    });

    const stillOpen = competition.status === "FROZEN" || competition.bonusDrawStatus === "PENDING";
    if (competition.status === "FROZEN" && latestPlan.prizeResolved) {
      try {
        await this.domain.attemptAutoFinalize(row.workspaceId, row.ownerCoadminUserId, competition.id, new Date());
      } catch (error) {
        this.logger?.error(
          { err: error, workspaceId: row.workspaceId, ownerCoadminUserId: row.ownerCoadminUserId, competitionId: competition.id },
          "leaderboard.verify_membership.auto_finalize_failed"
        );
        throw error;
      }
    }

    if (
      stillOpen &&
      latestPlan.prizeResolved &&
      latestPlan.freeplayResolved &&
      typeof this.domain.attemptCompleteFreeplayDraw === "function"
    ) {
      await this.domain.attemptCompleteFreeplayDraw(row.workspaceId, row.ownerCoadminUserId, competition.id, new Date());
    }

    if (!latestPlan.prizeResolved || (stillOpen && !latestPlan.freeplayResolved)) {
      const unresolved = latestPlan.toVerify.map((candidate) => {
        const rowMatch = candidates.find((item) => item.crmContactId === candidate.crmContactId);
        return {
          crmContactId: candidate.crmContactId,
          leaderboardRank: candidate.leaderboardRank,
          verificationErrorCode: rowMatch?.verificationErrorCode ?? null,
          verificationErrorMessage: rowMatch?.verificationErrorMessage ?? null
        };
      });
      this.logger?.warn(
        {
          workspaceId: row.workspaceId,
          ownerCoadminUserId: row.ownerCoadminUserId,
          competitionId: competition.id,
          prizeResolved: latestPlan.prizeResolved,
          freeplayResolved: latestPlan.freeplayResolved,
          unresolved
        },
        "leaderboard.verify_membership.unresolved"
      );
      throw retryableJobError(
        latestPlan.prizeResolved ? "FREEPLAY_UNRESOLVED" : "MEMBERSHIP_UNRESOLVED",
        `Membership is still unresolved for competition ${competition.id}`
      );
    }
  }

  private async verifyOneCandidate(input: {
    workspaceId: string;
    ownerCoadminUserId: string;
    competitionId: string;
    candidateId: string;
    integrationId: string;
    channelId: string;
    token: string;
  }): Promise<void> {
    const contact = await this.prisma.crmContact.findFirst({
      where: { id: input.candidateId, workspaceId: input.workspaceId }
    });

    if (!contact || contact.kind !== "PRIVATE" || !/^\d+$/.test(contact.telegramPeerId)) {
      await this.domain.setMembershipEligibility({
        workspaceId: input.workspaceId,
        ownerCoadminUserId: input.ownerCoadminUserId,
        competitionId: input.competitionId,
        crmContactId: input.candidateId,
        membershipStatus: "PENDING_REVIEW",
        actorUserId: input.ownerCoadminUserId,
        reason: "Missing stable private Telegram user id for membership check",
        idempotencyKey: `lb:verify-result:${input.competitionId}:${input.candidateId}:missing-peer`,
        verificationSource: "TELEGRAM_BOT_API",
        telegramChatMemberStatus: null,
        verifiedChannelId: input.channelId,
        botIntegrationId: input.integrationId,
        verificationErrorCode: "MISSING_TELEGRAM_USER_ID",
        verificationErrorMessage: "CrmContact is not PRIVATE with a numeric telegramPeerId",
        allowTelegramOverwrite: true
      });
      return;
    }

    try {
      const member = await this.client.getChatMember(input.token, input.channelId, contact.telegramPeerId);
      const mapped = mapTelegramChatMemberStatus(member.status);
      await this.domain.setMembershipEligibility({
        workspaceId: input.workspaceId,
        ownerCoadminUserId: input.ownerCoadminUserId,
        competitionId: input.competitionId,
        crmContactId: input.candidateId,
        membershipStatus: mapped.membershipStatus,
        actorUserId: input.ownerCoadminUserId,
        reason: "Telegram Bot API membership verification",
        ineligibilityReason: mapped.ineligibilityReason,
        idempotencyKey: `lb:verify-result:${input.competitionId}:${input.candidateId}:${member.status}`,
        verificationSource: "TELEGRAM_BOT_API",
        telegramChatMemberStatus: member.status,
        verifiedChannelId: input.channelId,
        botIntegrationId: input.integrationId,
        verificationErrorCode: null,
        verificationErrorMessage: null,
        allowTelegramOverwrite: true
      });
    } catch (error) {
      const code =
        error instanceof LeaderboardTelegramApiError
          ? String(error.telegramErrorCode ?? error.httpStatus)
          : "TELEGRAM_API_ERROR";
      const message =
        error instanceof LeaderboardTelegramApiError ? error.description : "Membership check failed";
      // Technical failure must stay PENDING_REVIEW — never auto NOT_ELIGIBLE.
      await this.domain.setMembershipEligibility({
        workspaceId: input.workspaceId,
        ownerCoadminUserId: input.ownerCoadminUserId,
        competitionId: input.competitionId,
        crmContactId: input.candidateId,
        membershipStatus: "PENDING_REVIEW",
        actorUserId: input.ownerCoadminUserId,
        reason: "Telegram membership API failure",
        idempotencyKey: `lb:verify-result:${input.competitionId}:${input.candidateId}:error:${code}`,
        verificationSource: "TELEGRAM_BOT_API",
        telegramChatMemberStatus: null,
        verifiedChannelId: input.channelId,
        botIntegrationId: input.integrationId,
        verificationErrorCode: truncate(code, 120),
        verificationErrorMessage: truncate(message, 500),
        allowTelegramOverwrite: true
      });

      // Per-user ambiguity (including HTTP 400 "member not found") stays
      // PENDING_REVIEW. Auth failures and rate limits fail the job so the
      // outbox backoff can retry without treating the player as ineligible.
      if (
        error instanceof LeaderboardTelegramApiError &&
        (error.httpStatus === 401 ||
          error.httpStatus === 403 ||
          error.telegramErrorCode === 401 ||
          error.telegramErrorCode === 403 ||
          error.retryAfterSeconds != null)
      ) {
        throw error;
      }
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

    const reservation = await this.prisma.leaderboardTelegramArtifact.create({
      data: {
        workspaceId: row.workspaceId,
        ownerCoadminUserId: row.ownerCoadminUserId,
        competitionId: competition.id,
        botIntegrationId: integration.id,
        artifactType: "PUBLIC_RESULTS",
        status: "RESERVED",
        chatId: integration.channelId
      }
    });
    let sent: Awaited<ReturnType<LeaderboardTelegramClient["sendMessage"]>>;
    try {
      sent = await this.client.sendMessage(token, integration.channelId, text);
    } catch (error) {
      if (error instanceof LeaderboardTelegramApiError && error.httpStatus !== 0) {
        await this.prisma.leaderboardTelegramArtifact.deleteMany({
          where: { id: reservation.id, status: "RESERVED", messageId: null }
        });
        throw error;
      }
      throw permanentError(
        "DELIVERY_AMBIGUOUS",
        "Telegram public-results delivery outcome is unknown; manual reconciliation is required"
      );
    }
    await this.prisma.leaderboardTelegramArtifact.update({
      where: { id: reservation.id },
      data: { status: "SENT", messageId: String(sent.messageId), sentAt: new Date() }
    });
    await this.prisma.leaderboardBotIntegration.update({
      where: { id: integration.id },
      data: { lastSuccessfulPostAt: new Date(), lastError: null }
    });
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
    const existing = await this.prisma.leaderboardTelegramArtifact.findUnique({
      where: {
        competitionId_artifactType: {
          competitionId: row.competitionId,
          artifactType: "FINAL_LEADERBOARD"
        }
      }
    });
    if (existing?.messageId && existing.chatId) {
      await this.outbox.enqueueWinnersPicture(row.workspaceId, row.ownerCoadminUserId, row.competitionId);
      return;
    }

    const published = await publishPublicLeaderboardSnapshot({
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
      skipRankAnnouncements: true,
      ...(this.logger ? { logger: this.logger } : {})
    });

    await this.prisma.leaderboardTelegramArtifact.upsert({
      where: {
        competitionId_artifactType: {
          competitionId: row.competitionId,
          artifactType: "FINAL_LEADERBOARD"
        }
      },
      create: {
        workspaceId: row.workspaceId,
        ownerCoadminUserId: row.ownerCoadminUserId,
        competitionId: row.competitionId,
        botIntegrationId: integration.id,
        artifactType: "FINAL_LEADERBOARD",
        status: "SENT",
        chatId: published.channelId,
        messageId: published.messageId,
        sentAt: new Date()
      },
      update: {
        botIntegrationId: integration.id,
        status: "SENT",
        chatId: published.channelId,
        messageId: published.messageId,
        sentAt: new Date()
      }
    });
    await this.outbox.enqueueWinnersPicture(row.workspaceId, row.ownerCoadminUserId, row.competitionId);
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

    const finalBoard = await this.prisma.leaderboardTelegramArtifact.findUnique({
      where: {
        competitionId_artifactType: {
          competitionId: row.competitionId,
          artifactType: "FINAL_LEADERBOARD"
        }
      }
    });
    if (!finalBoard?.messageId) {
      await this.outbox.enqueueFinalLeaderboard(row.workspaceId, row.ownerCoadminUserId, row.competitionId);
      throw new Error("FINAL_LEADERBOARD_NOT_SENT");
    }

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
    const png = await renderWinnersPictureCard({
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
    const sent = await this.client.sendPhoto(token, integration.channelId, png, {
      filename: "competition-winners.png"
    });
    await this.prisma.leaderboardTelegramArtifact.upsert({
      where: {
        competitionId_artifactType: {
          competitionId: row.competitionId,
          artifactType: "WINNERS_PICTURE"
        }
      },
      create: {
        workspaceId: row.workspaceId,
        ownerCoadminUserId: row.ownerCoadminUserId,
        competitionId: row.competitionId,
        botIntegrationId: integration.id,
        artifactType: "WINNERS_PICTURE",
        status: "SENT",
        chatId: integration.channelId,
        messageId: String(sent.messageId),
        sentAt: new Date()
      },
      update: {
        botIntegrationId: integration.id,
        status: "SENT",
        chatId: integration.channelId,
        messageId: String(sent.messageId),
        sentAt: new Date()
      }
    });
    await this.prisma.leaderboardBotIntegration.update({
      where: { id: integration.id },
      data: { lastSuccessfulPostAt: new Date(), lastError: null }
    });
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
      membershipStatus: candidate?.membershipStatus ?? "PENDING_REVIEW",
      ineligibilityReason: candidate?.ineligibilityReason ?? null,
      prizePoolCents: competition.prizePoolCents
    });

    await this.client.sendMessage(token, link.telegramUserId, text);
  }

  private async handleFailure(
    outboxId: string,
    integrationId: string,
    attempt: number,
    error: unknown,
    context?: {
      readonly jobType: string;
      readonly workspaceId: string;
      readonly ownerCoadminUserId: string;
      readonly competitionId: string | null;
    }
  ): Promise<void> {
    const apiError = error instanceof LeaderboardTelegramApiError ? error : null;
    const permanent =
      (error as { permanent?: boolean } | null)?.permanent === true ||
      (apiError?.permanent ?? false);
    const code = apiError
      ? String(apiError.telegramErrorCode ?? apiError.httpStatus)
      : ((error as { code?: string } | null)?.code ?? "TELEGRAM_JOB_FAILED");
    const message = apiError
      ? apiError.description
      : error instanceof Error
        ? error.message
        : "Telegram job failed";

    if (permanent || attempt >= MAX_ATTEMPTS) {
      const verifyExhausted = context?.jobType === "VERIFY_MEMBERSHIP" && !permanent && attempt >= MAX_ATTEMPTS;
      await this.failPermanent(
        outboxId,
        verifyExhausted ? null : integrationId,
        truncate(code, 120),
        truncate(message, 500)
      );
      if (verifyExhausted && context?.competitionId) {
        await this.recordVerificationExhausted(context.workspaceId, context.ownerCoadminUserId, context.competitionId, message);
      }
      return;
    }

    const retryAfterSeconds = apiError?.retryAfterSeconds;
    const backoffMs =
      retryAfterSeconds != null
        ? retryAfterSeconds * 1000
        : Math.min(60_000, 2 ** Math.min(attempt, 6) * 1000);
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

  /** One audit row per competition when membership retries are exhausted. Scheduler ticks do not write it again. */
  private async recordVerificationExhausted(
    workspaceId: string,
    ownerCoadminUserId: string,
    competitionId: string,
    message: string
  ): Promise<void> {
    const existing = await this.prisma.auditLog.findFirst({
      where: {
        workspaceId,
        action: "leaderboard.verification_exhausted",
        metadata: { path: ["competitionId"], equals: competitionId }
      },
      select: { id: true }
    });
    if (existing) return;
    const pending = await this.prisma.giveawayEligibilityCandidate.findMany({
      where: { competitionId, ownerCoadminUserId, membershipStatus: "PENDING_REVIEW" },
      orderBy: { leaderboardRank: "asc" },
      select: {
        crmContactId: true,
        leaderboardRank: true,
        verificationErrorCode: true,
        verificationErrorMessage: true
      }
    });
    await this.audit.record({
      workspaceId,
      actorId: null,
      action: "leaderboard.verification_exhausted",
      metadata: {
        competitionId,
        ownerCoadminUserId,
        message,
        pending
      }
    });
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

function retryableJobError(code: string, message: string): Error & { permanent: boolean; code: string } {
  const err = new Error(message) as Error & { permanent: boolean; code: string };
  err.permanent = false;
  err.code = code;
  return err;
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}
