import { Prisma, type PrismaClient } from "@prisma/client";
import { FreeplayService } from "../freeplay/freeplay.service";
import type { LeaderboardTelegramOutboxService } from "../leaderboard/telegram/leaderboard-telegram.outbox";
import {
  DAILY_DRAW_PRIZE_CENTS,
  DRAW_BASE_WEIGHT,
  DRAW_WINNER_COOLDOWN_DRAWS,
  POLL_DURATION_MS,
  POLL_HEADER_RECENT_THEME_LIMIT,
  POLL_SUPPRESSED_BY_THOUGHT_MODE,
  THOUGHT_REPEAT_LOOKBACK,
  type EngagementContentMode
} from "./engagement.constants";
import { formatPollHeaderMessage, selectPollHeaderTheme } from "./engagement.poll-header";
import { selectNativePollMessagesToPrune } from "./engagement.poll-visibility";
import {
  addChicagoDays,
  listSlotsInRange,
  latestDeclarationChicagoDate,
  declarationAnchorChicagoDates,
  declarationInstantForChicagoDate,
  isEligibleEngagementDeclarationDate,
  scoringChicagoDateForInstant
} from "./engagement.schedule";
import {
  closePollOutboxKey,
  postPollOutboxKey,
  postThoughtOutboxKey,
  countOptionVotes,
  parseStoredOptionCounts,
  nativeCountsFromPollOptions,
  winningOptionIndex
} from "./engagement.scoring";
import {
  candidateDrawWeight,
  dailyDrawAnnounceOutboxKey,
  dailyDrawFreeplayIdempotencyKey,
  dailyDrawOutboxKey,
  drawReferralWeightAtDeclaration,
  isDailyDrawEligibleChatMember,
  isInDailyDrawWinnerCooldown,
  selectWeightedDailyDrawCandidate,
  snapshotDailyDrawCandidates,
  type DailyDrawCandidate
} from "./engagement.draw";
import { renderDailyDrawWinnerCard } from "./engagement.draw-card";
import { shuffleIds, validateQuestionBank, type EngagementQuestionInput } from "./question-bank";
import { planPollMessageCleanup, type PollCleanupPlan } from "./engagement.poll-cleanup";
import { classifyThoughtUpserts, type ThoughtUpsertPlan, type ValidatedThought } from "./thought-bank";
import { formatThoughtMessage } from "./thought-messages";
import { orderThoughtCycle } from "./thought-rotation";
import {
  isMissedThoughtSlot,
  pollBlocksThoughtSlot,
  selectThoughtSlotsToEnsure,
  thoughtBlocksPollSlot
} from "./thought-schedule";
import { selectThoughtMessagesToPrune } from "./thought-visibility";
import {
  parseVoteCallbackData,
  formatClosedPollMessage,
  formatDailyDrawCaption,
  EMPTY_INLINE_KEYBOARD
} from "./engagement.messages";
import {
  LeaderboardTelegramApiError,
  type LeaderboardTelegramClient
} from "../leaderboard/telegram/leaderboard-telegram.client";
import { createCryptoWheelRng, type WheelRng } from "../leaderboard/wheel-rng";

export type EngagementVoteStatus =
  | "recorded"
  | "already_voted"
  | "updated"
  | "withdrawn"
  | "unregistered"
  | "closed"
  | "not_found"
  | "invalid";

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

export class EngagementService {
  public constructor(
    private readonly prisma: PrismaClient,
    private readonly outbox?: LeaderboardTelegramOutboxService,
    private readonly freeplay?: FreeplayService,
    private readonly rng: WheelRng = createCryptoWheelRng(),
    private readonly contentMode: EngagementContentMode = "POLL"
  ) {}

  public async importQuestionBank(rows: readonly EngagementQuestionInput[]): Promise<{ upserted: number }> {
    const validated = validateQuestionBank(rows);
    for (const row of validated) {
      await this.prisma.engagementQuestion.upsert({
        where: { externalId: row.externalId },
        update: {
          category: row.category,
          question: row.question,
          option1: row.option1,
          option2: row.option2,
          option3: row.option3,
          option4: row.option4,
          active: row.active
        },
        create: row
      });
    }
    return { upserted: validated.length };
  }

  public async importThoughtBank(rows: readonly ValidatedThought[]): Promise<ThoughtUpsertPlan> {
    const existing = await this.prisma.engagementThought.findMany({
      select: { externalId: true, category: true, text: true, active: true }
    });
    const plan = classifyThoughtUpserts(existing, rows);
    for (const row of rows) {
      await this.prisma.engagementThought.upsert({
        where: { externalId: row.externalId },
        update: { category: row.category, text: row.text, active: row.active },
        create: {
          externalId: row.externalId,
          category: row.category,
          text: row.text,
          active: row.active
        }
      });
    }
    return plan;
  }

  public async sweep(now = new Date()): Promise<void> {
    const integrations = await this.prisma.leaderboardBotIntegration.findMany({
      where: { disconnectedAt: null, postingEnabled: true, channelId: { not: null } }
    });
    for (const integration of integrations) {
      if (this.contentMode === "THOUGHT") {
        await this.suppressUnsentPolls(integration.id);
        await this.ensureThoughtSlots(integration, now);
        await this.enqueueDueThoughts(integration, now);
      } else {
        await this.ensureSlots(integration, now);
        await this.enqueueDuePosts(integration, now);
      }
      await this.closeDuePolls(integration, now);
      await this.enqueueDueDailyDraw(integration, now);
    }
  }

  public async voteFromCallback(input: {
    readonly botIntegrationId: string;
    readonly ownerCoadminUserId: string;
    readonly workspaceId: string;
    readonly telegramUserId: string;
    readonly data: string;
    readonly now?: Date;
  }): Promise<EngagementVoteStatus> {
    const parsed = parseVoteCallbackData(input.data);
    if (!parsed) return "invalid";
    const now = input.now ?? new Date();
    try {
      return await this.prisma.$transaction((tx) =>
        this.voteTx(tx, {
          pollId: parsed.pollId,
          botIntegrationId: input.botIntegrationId,
          ownerCoadminUserId: input.ownerCoadminUserId,
          workspaceId: input.workspaceId,
          telegramUserId: input.telegramUserId,
          optionIndex: parsed.optionIndex,
          now
        })
      );
    } catch (error) {
      if (isUniqueViolation(error)) return "already_voted";
      throw error;
    }
  }

  public async voteFromPollAnswer(input: {
    readonly botIntegrationId: string;
    readonly ownerCoadminUserId: string;
    readonly workspaceId: string;
    readonly telegramUserId: string;
    readonly telegramPollId: string;
    readonly optionIds: readonly number[];
    readonly now?: Date;
  }): Promise<EngagementVoteStatus> {
    const now = input.now ?? new Date();
    try {
      return await this.prisma.$transaction((tx) =>
        this.pollAnswerTx(tx, {
          botIntegrationId: input.botIntegrationId,
          ownerCoadminUserId: input.ownerCoadminUserId,
          workspaceId: input.workspaceId,
          telegramUserId: input.telegramUserId,
          telegramPollId: input.telegramPollId,
          optionIds: input.optionIds,
          now
        })
      );
    } catch (error) {
      if (isUniqueViolation(error)) return "already_voted";
      throw error;
    }
  }

  public async persistNativePollCounts(input: {
    readonly telegramPollId: string;
    readonly options: readonly { readonly voterCount: number }[];
    readonly isClosed: boolean;
  }): Promise<void> {
    if (!input.isClosed) return;
    const counts = nativeCountsFromPollOptions(input.options);
    if (!counts) return;
    await this.prisma.engagementPoll.updateMany({
      where: { telegramPollId: input.telegramPollId, closeEditedAt: null },
      data: { optionCountsJson: counts }
    });
  }

  /**
   * Deletes a settled legacy callback poll from the channel and posts the next scheduled slot
   * early as an anonymous native Telegram poll (used for one-time channel cleanup).
   */
  public async replaceLegacyVisiblePoll(input: {
    readonly ownerCoadminUserId: string;
    readonly client: LeaderboardTelegramClient;
    readonly token: string;
    readonly now?: Date;
  }): Promise<{
    readonly deletedLegacyMessageId: string | null;
    readonly legacyPollId: string | null;
    readonly pollId: string;
    readonly telegramMessageId: string;
    readonly telegramPollId: string;
    readonly questionText: string;
  }> {
    const now = input.now ?? new Date();
    const integration = await this.prisma.leaderboardBotIntegration.findUnique({
      where: { ownerCoadminUserId: input.ownerCoadminUserId }
    });
    if (!integration?.channelId || integration.disconnectedAt || !integration.postingEnabled) {
      throw new Error("Integration not ready for engagement polls");
    }

    const existingNative = await this.prisma.engagementPoll.findFirst({
      where: {
        ownerCoadminUserId: input.ownerCoadminUserId,
        status: { in: ["OPEN", "POSTING"] },
        closesAt: { gt: now },
        telegramPollId: { not: null }
      }
    });
    if (existingNative?.telegramMessageId && existingNative.telegramPollId) {
      return {
        deletedLegacyMessageId: null,
        legacyPollId: null,
        pollId: existingNative.id,
        telegramMessageId: existingNative.telegramMessageId,
        telegramPollId: existingNative.telegramPollId,
        questionText: existingNative.questionText ?? ""
      };
    }

    const legacy = await this.prisma.engagementPoll.findFirst({
      where: {
        ownerCoadminUserId: input.ownerCoadminUserId,
        status: "SETTLED",
        telegramPollId: null,
        telegramMessageId: { not: null },
        channelId: integration.channelId
      },
      orderBy: { settledAt: "desc" }
    });

    let deletedLegacyMessageId: string | null = null;
    if (legacy?.telegramMessageId && legacy.channelId) {
      try {
        await input.client.deleteMessage(
          input.token,
          legacy.channelId,
          Number(legacy.telegramMessageId)
        );
        deletedLegacyMessageId = legacy.telegramMessageId;
      } catch (error) {
        if (
          !(
            error instanceof LeaderboardTelegramApiError &&
            /message to delete not found|message can't be deleted/i.test(error.description)
          )
        ) {
          throw error;
        }
      }
      await this.prisma.engagementPoll.update({
        where: { id: legacy.id },
        data: { telegramMessageId: null }
      });
    }

    const scheduled = await this.prisma.engagementPoll.findFirst({
      where: {
        ownerCoadminUserId: input.ownerCoadminUserId,
        botIntegrationId: integration.id,
        status: "SCHEDULED",
        closesAt: { gt: now },
        telegramMessageId: null
      },
      orderBy: { opensAt: "asc" }
    });
    if (!scheduled) {
      throw new Error("No scheduled poll slot available for immediate native replacement");
    }

    const closesAt = new Date(now.getTime() + POLL_DURATION_MS);
    const chicagoDate = scoringChicagoDateForInstant(closesAt);
    const claimed = await this.prisma.$transaction(async (tx) => {
      const ok = await this.claimPostTx(tx, scheduled.id, now);
      if (!ok) return false;
      await tx.engagementPoll.update({
        where: { id: scheduled.id },
        data: { opensAt: now, closesAt, chicagoDate }
      });
      return true;
    });
    if (!claimed) {
      throw new Error("Failed to claim scheduled poll for native replacement");
    }

    await this.completePost(scheduled.id, input.client, input.token);
    const posted = await this.prisma.engagementPoll.findUniqueOrThrow({ where: { id: scheduled.id } });
    if (!posted.telegramMessageId || !posted.telegramPollId) {
      throw new Error("Replacement poll posted without native Telegram ids");
    }

    return {
      deletedLegacyMessageId,
      legacyPollId: legacy?.id ?? null,
      pollId: posted.id,
      telegramMessageId: posted.telegramMessageId,
      telegramPollId: posted.telegramPollId,
      questionText: posted.questionText ?? ""
    };
  }

  public async completePost(
    pollId: string,
    client: LeaderboardTelegramClient,
    token: string
  ): Promise<void> {
    const poll = await this.prisma.engagementPoll.findUnique({ where: { id: pollId } });
    if (!poll) return;
    if (this.contentMode === "THOUGHT" && !poll.telegramMessageId) {
      await this.prisma.engagementPoll.updateMany({
        where: { id: pollId, telegramMessageId: null, status: { in: ["SCHEDULED", "POSTING"] } },
        data: { status: "SCHEDULED", lastError: POLL_SUPPRESSED_BY_THOUGHT_MODE }
      });
      return;
    }
    if (!poll.telegramMessageId) {
      if (!poll.channelId || !poll.questionText || !poll.option1 || !client.sendPoll) return;
      if (!poll.telegramHeaderMessageId) {
        const recent = await this.prisma.engagementPoll.findMany({
          where: {
            ownerCoadminUserId: poll.ownerCoadminUserId,
            channelId: poll.channelId,
            headerThemeId: { not: null },
            id: { not: pollId }
          },
          select: { headerThemeId: true, postedAt: true },
          orderBy: [{ postedAt: "desc" }, { id: "desc" }],
          take: POLL_HEADER_RECENT_THEME_LIMIT
        });
        const theme = selectPollHeaderTheme(
          poll.id,
          recent.map((row) => row.headerThemeId).filter((id): id is string => Boolean(id)).reverse()
        );
        const header = await client.sendMessage(
          token,
          poll.channelId,
          formatPollHeaderMessage(theme)
        );
        await this.prisma.engagementPoll.updateMany({
          where: { id: pollId, telegramHeaderMessageId: null },
          data: {
            telegramHeaderMessageId: String(header.messageId),
            headerThemeId: theme.id
          }
        });
      }
      const sent = await client.sendPoll(token, poll.channelId, {
        question: poll.questionText,
        options: [poll.option1, poll.option2!, poll.option3!, poll.option4!],
        isAnonymous: true,
        type: "regular",
        allowsMultipleAnswers: false,
        allowsRevoting: false
      });
      const telegramPollId = sent.poll?.id;
      if (!telegramPollId) {
        throw new Error("Telegram sendPoll did not return a native poll id");
      }
      await this.prisma.engagementPoll.updateMany({
        where: { id: pollId, telegramMessageId: null },
        data: {
          telegramMessageId: String(sent.messageId),
          telegramPollId,
          status: "OPEN",
          postedAt: new Date()
        }
      });
    } else if (poll.status === "POSTING") {
      await this.prisma.engagementPoll.updateMany({
        where: { id: pollId, status: "POSTING" },
        data: { status: "OPEN", postedAt: poll.postedAt ?? new Date() }
      });
    }

    const posted = await this.prisma.engagementPoll.findUnique({ where: { id: pollId } });
    if (!posted?.channelId || !posted.telegramMessageId || !posted.telegramPollId) return;
    await this.pruneExcessVisibleNativePollMessages({
      ownerCoadminUserId: posted.ownerCoadminUserId,
      channelId: posted.channelId,
      client,
      token
    });
  }

  /**
   * Keeps only the newest VISIBLE_NATIVE_POLL_LIMIT native poll sets in the channel.
   * A set is the decorative header plus the native poll. Candidates come solely
   * from durable engagement_polls rows with telegram_poll_id set.
   * Telegram deletion errors never block a newly posted poll.
   */
  private async pruneExcessVisibleNativePollMessages(input: {
    readonly ownerCoadminUserId: string;
    readonly channelId: string;
    readonly client: LeaderboardTelegramClient;
    readonly token: string;
  }): Promise<void> {
    const visible = await this.prisma.engagementPoll.findMany({
      where: {
        ownerCoadminUserId: input.ownerCoadminUserId,
        channelId: input.channelId,
        telegramPollId: { not: null },
        telegramMessageId: { not: null }
      },
      select: {
        id: true,
        channelId: true,
        telegramMessageId: true,
        telegramPollId: true,
        telegramHeaderMessageId: true,
        postedAt: true
      },
      orderBy: [{ postedAt: "asc" }, { id: "asc" }]
    });
    const candidates = visible.flatMap((row) => {
      if (!row.channelId || !row.telegramMessageId || !row.telegramPollId) return [];
      return [
        {
          id: row.id,
          channelId: row.channelId,
          telegramMessageId: row.telegramMessageId,
          telegramPollId: row.telegramPollId,
          telegramHeaderMessageId: row.telegramHeaderMessageId,
          postedAt: row.postedAt
        }
      ];
    });
    const toPrune = selectNativePollMessagesToPrune(candidates);
    for (const old of toPrune) {
      const headerDeleted = old.telegramHeaderMessageId
        ? await this.deleteChannelMessageBestEffort(
            input.client,
            input.token,
            old.channelId,
            Number(old.telegramHeaderMessageId)
          )
        : true;
      const pollDeleted = await this.deleteChannelMessageBestEffort(
        input.client,
        input.token,
        old.channelId,
        Number(old.telegramMessageId)
      );
      // Clear only this poll set's durable message refs so retries cannot re-delete
      // unrelated channel messages. Keep IDs when Telegram deletion failed for a
      // reason other than "already gone" so the next post can retry.
      const data: { telegramMessageId?: null; telegramHeaderMessageId?: null } = {};
      if (pollDeleted) data.telegramMessageId = null;
      if (headerDeleted) data.telegramHeaderMessageId = null;
      if (Object.keys(data).length === 0) continue;
      await this.prisma.engagementPoll.updateMany({
        where: {
          id: old.id,
          channelId: old.channelId,
          telegramPollId: old.telegramPollId
        },
        data
      });
    }
  }

  private async deleteChannelMessageBestEffort(
    client: LeaderboardTelegramClient,
    token: string,
    channelId: string,
    messageId: number
  ): Promise<boolean> {
    try {
      await client.deleteMessage(token, channelId, messageId);
      return true;
    } catch (error) {
      return isTelegramMessageMissingError(error);
    }
  }

  public async completeClose(
    pollId: string,
    client: LeaderboardTelegramClient,
    token: string
  ): Promise<void> {
    const poll = await this.prisma.engagementPoll.findUnique({ where: { id: pollId } });
    if (!poll?.telegramMessageId || !poll.channelId || !poll.questionText) return;

    if (poll.telegramPollId) {
      await this.completeNativeClose(poll, client, token);
      return;
    }

    if (poll.closeEditedAt) return;
    const votes = await this.prisma.engagementVote.findMany({
      where: { pollId },
      select: { optionIndex: true }
    });
    const counts = countOptionVotes(votes.map((vote) => vote.optionIndex));
    const options = [poll.option1!, poll.option2!, poll.option3!, poll.option4!] as [
      string,
      string,
      string,
      string
    ];
    await client.editMessageText(
      token,
      poll.channelId,
      Number(poll.telegramMessageId),
      formatClosedPollMessage({
        question: poll.questionText,
        options,
        counts
      }),
      undefined,
      EMPTY_INLINE_KEYBOARD
    );
    await this.prisma.engagementPoll.updateMany({
      where: { id: pollId, closeEditedAt: null },
      data: { closeEditedAt: new Date() }
    });
  }

  private async completeNativeClose(
    poll: {
      id: string;
      channelId: string | null;
      telegramMessageId: string | null;
      telegramPollId: string | null;
      closeEditedAt: Date | null;
      status: string;
      optionCountsJson: unknown;
    },
    client: LeaderboardTelegramClient,
    token: string
  ): Promise<void> {
    if (!poll.channelId || !poll.telegramMessageId) return;
    if (!client.stopPoll) {
      throw new Error("Telegram client does not support stopPoll");
    }
    let counts = parseStoredOptionCounts(poll.optionCountsJson);
    if (!poll.closeEditedAt) {
      try {
        const stopped = await client.stopPoll(token, poll.channelId, Number(poll.telegramMessageId));
        counts = nativeCountsFromPollOptions(stopped.options) ?? counts;
      } catch (error) {
        if (!isPollAlreadyClosedError(error)) throw error;
      }
      if (counts) {
        await this.prisma.engagementPoll.updateMany({
          where: { id: poll.id, closeEditedAt: null },
          data: { optionCountsJson: counts }
        });
      }
    }
    const latest = await this.prisma.engagementPoll.findUnique({ where: { id: poll.id } });
    if (latest && latest.status !== "SETTLED") {
      await this.prisma.$transaction((tx) => this.settleTx(tx, poll.id, new Date()));
    }
    await this.prisma.engagementPoll.updateMany({
      where: { id: poll.id, closeEditedAt: null },
      data: { closeEditedAt: new Date() }
    });
  }

  public async completeAnnounce(
    _dailyResultId: string,
    _client: LeaderboardTelegramClient,
    _token: string
  ): Promise<void> {
    // Old poll-ranking Top 3 $5/$2/$1 declaration stays disabled.
  }

  public async completeDailyDraw(input: {
    readonly ownerCoadminUserId: string;
    readonly chicagoDate: string;
    readonly client: LeaderboardTelegramClient;
    readonly token: string;
    readonly now?: Date;
  }): Promise<void> {
    const now = input.now ?? new Date();
    const declareAt = declarationInstantForChicagoDate(input.chicagoDate);
    if (now.getTime() < declareAt.getTime()) return;
    const integration = await this.prisma.leaderboardBotIntegration.findUnique({
      where: { ownerCoadminUserId: input.ownerCoadminUserId }
    });
    if (!integration || integration.disconnectedAt || !integration.channelId || !integration.postingEnabled) {
      return;
    }
    const anchors = await this.declarationAnchorDates(integration.ownerCoadminUserId);
    if (!isEligibleEngagementDeclarationDate(input.chicagoDate, anchors)) {
      return;
    }
    const existing = await this.prisma.engagementDailyDraw.findUnique({
      where: {
        ownerCoadminUserId_chicagoDate: {
          ownerCoadminUserId: integration.ownerCoadminUserId,
          chicagoDate: input.chicagoDate
        }
      }
    });
    if (existing) {
      await this.ensureDailyDrawClaimAndAnnounce(existing.id, integration, now);
      return;
    }
    const candidates = await this.loadDailyDrawCandidates(integration, input.client, input.token, input.chicagoDate, declareAt);
    const snapshot = snapshotDailyDrawCandidates(candidates);
    const totalWeight = candidates.reduce((sum, row) => sum + row.totalWeight, 0);
    if (candidates.length === 0 || totalWeight <= 0) {
      try {
        await this.prisma.engagementDailyDraw.create({
          data: {
            workspaceId: integration.workspaceId,
            ownerCoadminUserId: integration.ownerCoadminUserId,
            botIntegrationId: integration.id,
            chicagoDate: input.chicagoDate,
            status: "NO_ELIGIBLE",
            candidateCount: 0,
            totalWeight: 0,
            snapshotJson: snapshot as unknown as Prisma.InputJsonValue,
            channelId: integration.channelId,
            drawnAt: now
          }
        });
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
      }
      return;
    }
    const picked = selectWeightedDailyDrawCandidate(candidates, this.rng);
    const winner = picked.selected;
    const grants = this.freeplay ?? new FreeplayService({ prisma: this.prisma });
    let drawId: string | null = null;
    try {
      drawId = await this.prisma.$transaction(async (tx) => {
        const created = await tx.engagementDailyDraw.create({
          data: {
            workspaceId: integration.workspaceId,
            ownerCoadminUserId: integration.ownerCoadminUserId,
            botIntegrationId: integration.id,
            chicagoDate: input.chicagoDate,
            status: "DRAWN",
            winnerCrmContactId: winner.crmContactId,
            winnerTelegramUserId: winner.telegramUserId,
            winnerBaseWeight: winner.baseWeight,
            winnerReferralWeight: winner.referralWeight,
            winnerTotalWeight: winner.totalWeight,
            winnerActiveReferralCount: winner.activeReferralCount,
            candidateCount: candidates.length,
            totalWeight: picked.totalWeight,
            randomPick: picked.pick,
            snapshotJson: snapshot as unknown as Prisma.InputJsonValue,
            channelId: integration.channelId,
            drawnAt: now
          }
        });
        const granted = await grants.grantEngagementClaim({
          workspaceId: integration.workspaceId,
          ownerCoadminUserId: integration.ownerCoadminUserId,
          crmContactId: winner.crmContactId,
          amountCents: DAILY_DRAW_PRIZE_CENTS,
          idempotencyKey: dailyDrawFreeplayIdempotencyKey(integration.ownerCoadminUserId, input.chicagoDate),
          source: "ENGAGEMENT_DAILY_DRAW",
          tx
        });
        await tx.engagementDailyDraw.update({
          where: { id: created.id },
          data: { freeplayClaimId: granted.claimId }
        });
        return created.id;
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const raced = await this.prisma.engagementDailyDraw.findUnique({
        where: {
          ownerCoadminUserId_chicagoDate: {
            ownerCoadminUserId: integration.ownerCoadminUserId,
            chicagoDate: input.chicagoDate
          }
        }
      });
      drawId = raced?.id ?? null;
    }
    if (!drawId) return;
    await this.ensureDailyDrawClaimAndAnnounce(drawId, integration, now);
  }

  public async completeDailyDrawAnnounce(
    drawId: string,
    client: LeaderboardTelegramClient,
    token: string
  ): Promise<void> {
    const draw = await this.prisma.engagementDailyDraw.findUnique({
      where: { id: drawId },
      include: { winnerContact: true }
    });
    if (!draw || draw.telegramMessageId || !draw.channelId || !draw.winnerCrmContactId) {
      if (draw?.telegramMessageId && draw.status === "DRAWN") {
        await this.prisma.engagementDailyDraw.updateMany({
          where: { id: drawId, status: "DRAWN" },
          data: { status: "ANNOUNCED", announcedAt: draw.announcedAt ?? new Date() }
        });
      }
      return;
    }
    if (!draw.freeplayClaimId) {
      const grants = this.freeplay ?? new FreeplayService({ prisma: this.prisma });
      const granted = await grants.grantEngagementClaim({
        workspaceId: draw.workspaceId,
        ownerCoadminUserId: draw.ownerCoadminUserId,
        crmContactId: draw.winnerCrmContactId,
        amountCents: DAILY_DRAW_PRIZE_CENTS,
        idempotencyKey: dailyDrawFreeplayIdempotencyKey(draw.ownerCoadminUserId, draw.chicagoDate),
        source: "ENGAGEMENT_DAILY_DRAW"
      });
      await this.prisma.engagementDailyDraw.update({
        where: { id: draw.id },
        data: { freeplayClaimId: granted.claimId }
      });
    }
    const displayName = draw.winnerContact?.displayName?.trim() || "Player";
    const photo = await renderDailyDrawWinnerCard({
      displayName,
      activeReferralCount: draw.winnerActiveReferralCount ?? 0,
      referralWeight: draw.winnerReferralWeight ?? 0
    });
    const sent = await client.sendPhoto(token, draw.channelId, photo, {
      caption: formatDailyDrawCaption({
        displayName,
        referralWeight: draw.winnerReferralWeight ?? 0,
        activeReferralCount: draw.winnerActiveReferralCount ?? 0
      }),
      filename: "daily-freeplay-winner.png"
    });
    await this.prisma.engagementDailyDraw.update({
      where: { id: drawId },
      data: { telegramMessageId: String(sent.messageId) }
    });
    await this.prisma.engagementDailyDraw.updateMany({
      where: { id: drawId, status: "DRAWN" },
      data: { status: "ANNOUNCED", announcedAt: new Date() }
    });
  }

  private async voteTx(
    tx: Prisma.TransactionClient,
    input: {
      pollId: string;
      botIntegrationId: string;
      ownerCoadminUserId: string;
      workspaceId: string;
      telegramUserId: string;
      optionIndex: number;
      now: Date;
    }
  ): Promise<EngagementVoteStatus> {
    const locked = await tx.$queryRaw<
      Array<{
        id: string;
        status: string;
        closesAt: Date;
        botIntegrationId: string;
      }>
    >`
      SELECT id, status, closes_at AS "closesAt", bot_integration_id AS "botIntegrationId"
      FROM engagement_polls
      WHERE id = ${input.pollId}::uuid
      FOR UPDATE
    `;
    const poll = locked[0];
    if (!poll || poll.botIntegrationId !== input.botIntegrationId) return "not_found";
    if (poll.status !== "OPEN" || input.now.getTime() >= poll.closesAt.getTime()) return "closed";
    const link = await tx.leaderboardBotPlayerLink.findUnique({
      where: {
        botIntegrationId_telegramUserId: {
          botIntegrationId: input.botIntegrationId,
          telegramUserId: input.telegramUserId
        }
      }
    });
    if (!link || link.ownerCoadminUserId !== input.ownerCoadminUserId) return "unregistered";
    await tx.engagementVote.create({
      data: {
        pollId: poll.id,
        workspaceId: input.workspaceId,
        ownerCoadminUserId: input.ownerCoadminUserId,
        telegramUserId: input.telegramUserId,
        crmContactId: link.crmContactId,
        optionIndex: input.optionIndex,
        votedAt: input.now
      }
    });
    return "recorded";
  }

  private async pollAnswerTx(
    tx: Prisma.TransactionClient,
    input: {
      botIntegrationId: string;
      ownerCoadminUserId: string;
      workspaceId: string;
      telegramUserId: string;
      telegramPollId: string;
      optionIds: readonly number[];
      now: Date;
    }
  ): Promise<EngagementVoteStatus> {
    const locked = await tx.$queryRaw<
      Array<{
        id: string;
        status: string;
        closesAt: Date;
        botIntegrationId: string;
      }>
    >`
      SELECT id, status, closes_at AS "closesAt", bot_integration_id AS "botIntegrationId"
      FROM engagement_polls
      WHERE telegram_poll_id = ${input.telegramPollId}
      FOR UPDATE
    `;
    const poll = locked[0];
    if (!poll || poll.botIntegrationId !== input.botIntegrationId) return "not_found";
    if (poll.status !== "OPEN" || input.now.getTime() >= poll.closesAt.getTime()) return "closed";

    const existing = await tx.engagementVote.findUnique({
      where: {
        pollId_telegramUserId: {
          pollId: poll.id,
          telegramUserId: input.telegramUserId
        }
      }
    });

    if (input.optionIds.length === 0) {
      if (existing) {
        await tx.engagementVote.delete({ where: { id: existing.id } });
      }
      return "withdrawn";
    }

    const optionIndex = input.optionIds[0];
    if (optionIndex == null || optionIndex < 0 || optionIndex > 3) return "invalid";

    const link = await tx.leaderboardBotPlayerLink.findUnique({
      where: {
        botIntegrationId_telegramUserId: {
          botIntegrationId: input.botIntegrationId,
          telegramUserId: input.telegramUserId
        }
      }
    });
    if (!link || link.ownerCoadminUserId !== input.ownerCoadminUserId) return "unregistered";

    if (existing) {
      if (existing.optionIndex === optionIndex) return "recorded";
      await tx.engagementVote.update({
        where: { id: existing.id },
        data: { optionIndex, votedAt: input.now }
      });
      return "updated";
    }

    await tx.engagementVote.create({
      data: {
        pollId: poll.id,
        workspaceId: input.workspaceId,
        ownerCoadminUserId: input.ownerCoadminUserId,
        telegramUserId: input.telegramUserId,
        crmContactId: link.crmContactId,
        optionIndex,
        votedAt: input.now
      }
    });
    return "recorded";
  }

  private async ensureSlots(
    integration: {
      id: string;
      workspaceId: string;
      ownerCoadminUserId: string;
      channelId: string | null;
    },
    now: Date
  ): Promise<void> {
    const slots = listSlotsInRange(new Date(now.getTime() - 36 * 3600_000), new Date(now.getTime() + 36 * 3600_000));
    for (const slot of slots) {
      if (slot.closesAt.getTime() <= now.getTime()) continue;
      try {
        await this.prisma.engagementPoll.create({
          data: {
            workspaceId: integration.workspaceId,
            ownerCoadminUserId: integration.ownerCoadminUserId,
            botIntegrationId: integration.id,
            slotKey: slot.slotKey,
            opensAt: slot.opensAt,
            closesAt: slot.closesAt,
            chicagoDate: slot.chicagoDate,
            status: "SCHEDULED",
            channelId: integration.channelId
          }
        });
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
      }
    }
  }

  private async enqueueDuePosts(
    integration: { id: string; workspaceId: string; ownerCoadminUserId: string },
    now: Date
  ): Promise<void> {
    const due = await this.prisma.engagementPoll.findMany({
      where: {
        botIntegrationId: integration.id,
        status: { in: ["SCHEDULED", "POSTING"] },
        opensAt: { lte: now },
        closesAt: { gt: now }
      }
    });
    for (const poll of due) {
      const thought = await this.prisma.engagementThoughtPost.findUnique({
        where: {
          ownerCoadminUserId_slotKey: {
            ownerCoadminUserId: poll.ownerCoadminUserId,
            slotKey: poll.slotKey
          }
        },
        select: { status: true }
      });
      if (thoughtBlocksPollSlot(thought)) continue;
      if (poll.status === "SCHEDULED") {
        const claimed = await this.prisma.$transaction((tx) => this.claimPostTx(tx, poll.id, now));
        if (!claimed) continue;
        await this.prisma.engagementThoughtPost.updateMany({
          where: {
            ownerCoadminUserId: poll.ownerCoadminUserId,
            slotKey: poll.slotKey,
            status: "SCHEDULED"
          },
          data: { status: "SKIPPED", lastError: "skipped:poll-mode" }
        });
      }
      if (!this.outbox) continue;
      await this.outbox.enqueueEngagementJob({
        workspaceId: integration.workspaceId,
        ownerCoadminUserId: integration.ownerCoadminUserId,
        jobType: "POST_ENGAGEMENT_POLL",
        idempotencyKey: postPollOutboxKey(poll.id),
        payloadJson: { pollId: poll.id },
        resetTerminal: poll.lastError === POLL_SUPPRESSED_BY_THOUGHT_MODE
      });
    }
  }

  private async claimPostTx(tx: Prisma.TransactionClient, pollId: string, now: Date): Promise<boolean> {
    const claimed = await tx.engagementPoll.updateMany({
      where: { id: pollId, status: "SCHEDULED" },
      data: { status: "POSTING" }
    });
    if (claimed.count !== 1) return false;
    const poll = await tx.engagementPoll.findUnique({ where: { id: pollId } });
    if (!poll) return false;
    const drawn = await this.drawNextQuestionTx(tx, poll.ownerCoadminUserId, poll.workspaceId, now);
    await tx.engagementPoll.update({
      where: { id: pollId },
      data: {
        questionId: drawn.question.id,
        cycleId: drawn.cycleId,
        questionText: drawn.question.question,
        option1: drawn.question.option1,
        option2: drawn.question.option2,
        option3: drawn.question.option3,
        option4: drawn.question.option4,
        category: drawn.question.category,
        lastError: null
      }
    });
    return true;
  }

  private async drawNextQuestionTx(
    tx: Prisma.TransactionClient,
    ownerCoadminUserId: string,
    workspaceId: string,
    now: Date
  ): Promise<{
    cycleId: string;
    question: {
      id: string;
      question: string;
      option1: string;
      option2: string;
      option3: string;
      option4: string;
      category: string;
    };
  }> {
    const active = await tx.engagementQuestion.findMany({ where: { active: true } });
    if (active.length === 0) throw new Error("No active engagement questions imported");
    let cycle = await this.ensureOpenCycleTx(tx, ownerCoadminUserId, workspaceId, now, active);
    const item = await tx.$queryRaw<Array<{ id: string; questionId: string; cycleId: string }>>`
      SELECT id, question_id AS "questionId", cycle_id AS "cycleId"
      FROM engagement_question_cycle_items
      WHERE cycle_id = ${cycle.id}::uuid AND used_at IS NULL
      ORDER BY draw_order ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    `;
    let chosen = item[0];
    if (!chosen) {
      const unused = await tx.engagementQuestionCycleItem.count({
        where: { cycleId: cycle.id, usedAt: null }
      });
      if (unused > 0) {
        throw new Error("Engagement question draw contended");
      }
      await tx.engagementQuestionCycle.updateMany({
        where: { id: cycle.id, exhaustedAt: null },
        data: { exhaustedAt: now }
      });
      cycle = await this.ensureOpenCycleTx(tx, ownerCoadminUserId, workspaceId, now, active);
      const next = await tx.$queryRaw<Array<{ id: string; questionId: string; cycleId: string }>>`
        SELECT id, question_id AS "questionId", cycle_id AS "cycleId"
        FROM engagement_question_cycle_items
        WHERE cycle_id = ${cycle.id}::uuid AND used_at IS NULL
        ORDER BY draw_order ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      `;
      chosen = next[0];
    }
    if (!chosen) throw new Error("Failed to draw an engagement question");
    const marked = await tx.engagementQuestionCycleItem.updateMany({
      where: { id: chosen.id, usedAt: null },
      data: { usedAt: now }
    });
    if (marked.count !== 1) throw new Error("Engagement question already drawn");
    const remaining = await tx.engagementQuestionCycleItem.count({
      where: { cycleId: chosen.cycleId, usedAt: null }
    });
    if (remaining === 0) {
      await tx.engagementQuestionCycle.update({
        where: { id: chosen.cycleId },
        data: { exhaustedAt: now }
      });
    }
    const question = active.find((q) => q.id === chosen.questionId);
    if (!question) throw new Error("Drawn engagement question is missing");
    return { cycleId: chosen.cycleId, question };
  }

  private async ensureOpenCycleTx(
    tx: Prisma.TransactionClient,
    ownerCoadminUserId: string,
    workspaceId: string,
    now: Date,
    active: Array<{ id: string }>
  ) {
    const open = await tx.engagementQuestionCycle.findFirst({
      where: { ownerCoadminUserId, exhaustedAt: null },
      orderBy: { cycleNumber: "desc" }
    });
    if (open) return open;
    try {
      return await this.createCycleTx(tx, ownerCoadminUserId, workspaceId, now, active);
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const raced = await tx.engagementQuestionCycle.findFirst({
        where: { ownerCoadminUserId, exhaustedAt: null },
        orderBy: { cycleNumber: "desc" }
      });
      if (!raced) throw error;
      return raced;
    }
  }

  private async createCycleTx(
    tx: Prisma.TransactionClient,
    ownerCoadminUserId: string,
    workspaceId: string,
    now: Date,
    active: Array<{ id: string }>
  ) {
    const last = await tx.engagementQuestionCycle.findFirst({
      where: { ownerCoadminUserId },
      orderBy: { cycleNumber: "desc" }
    });
    const cycle = await tx.engagementQuestionCycle.create({
      data: {
        workspaceId,
        ownerCoadminUserId,
        cycleNumber: (last?.cycleNumber ?? 0) + 1,
        shuffledAt: now
      }
    });
    const shuffled = shuffleIds(active);
    await tx.engagementQuestionCycleItem.createMany({
      data: shuffled.map((question, drawOrder) => ({
        cycleId: cycle.id,
        questionId: question.id,
        drawOrder
      }))
    });
    return cycle;
  }

  private async closeDuePolls(
    integration: { id: string; workspaceId: string; ownerCoadminUserId: string },
    now: Date
  ): Promise<void> {
    const due = await this.prisma.engagementPoll.findMany({
      where: {
        botIntegrationId: integration.id,
        OR: [
          { status: { in: ["OPEN", "CLOSING", "CLOSED"] }, closesAt: { lte: now } },
          { status: "SETTLED", closeEditedAt: null, telegramMessageId: { not: null } }
        ]
      }
    });
    for (const poll of due) {
      if (poll.telegramPollId) {
        if (poll.status === "OPEN") {
          await this.prisma.engagementPoll.updateMany({
            where: { id: poll.id, status: "OPEN" },
            data: { status: "CLOSING", closedAt: now }
          });
        }
      } else if (poll.status !== "SETTLED") {
        await this.prisma.$transaction((tx) => this.settleTx(tx, poll.id, now));
      }
      if (!this.outbox) continue;
      await this.outbox.enqueueEngagementJob({
        workspaceId: integration.workspaceId,
        ownerCoadminUserId: integration.ownerCoadminUserId,
        jobType: "CLOSE_ENGAGEMENT_POLL",
        idempotencyKey: closePollOutboxKey(poll.id),
        payloadJson: { pollId: poll.id }
      });
    }
  }

  private async settleTx(tx: Prisma.TransactionClient, pollId: string, now: Date): Promise<void> {
    await tx.$queryRaw`
      SELECT id FROM engagement_polls WHERE id = ${pollId}::uuid FOR UPDATE
    `;
    const claimed = await tx.engagementPoll.updateMany({
      where: { id: pollId, status: "OPEN" },
      data: { status: "CLOSING", closedAt: now }
    });
    const poll = await tx.engagementPoll.findUnique({ where: { id: pollId } });
    if (!poll) return;
    if (poll.status === "SETTLED") return;
    if (claimed.count !== 1 && poll.status !== "CLOSING" && poll.status !== "CLOSED") return;
    const votes = await tx.engagementVote.findMany({ where: { pollId } });
    const registeredCounts = countOptionVotes(votes.map((vote) => vote.optionIndex));
    const nativeCounts = poll.telegramPollId ? parseStoredOptionCounts(poll.optionCountsJson) : null;
    const counts = nativeCounts ?? registeredCounts;
    const totalVotes = counts.reduce((sum, n) => sum + n, 0);
    const winner = totalVotes > 0 ? winningOptionIndex(counts) : null;
    await tx.engagementPoll.update({
      where: { id: pollId },
      data: {
        status: "SETTLED",
        settledAt: now,
        optionCountsJson: counts,
        winningOptionIndex: winner,
        closedAt: poll.closedAt ?? now
      }
    });
  }

  private async enqueueDueDailyDraw(
    integration: {
      id: string;
      workspaceId: string;
      ownerCoadminUserId: string;
      channelId: string | null;
    },
    now: Date
  ): Promise<void> {
    if (!this.outbox) return;
    const chicagoDate = latestDeclarationChicagoDate(now);
    const declareAt = declarationInstantForChicagoDate(chicagoDate);
    if (now.getTime() < declareAt.getTime()) return;
    const anchors = await this.declarationAnchorDates(integration.ownerCoadminUserId);
    if (!isEligibleEngagementDeclarationDate(chicagoDate, anchors)) {
      return;
    }
    const existing = await this.prisma.engagementDailyDraw.findUnique({
      where: {
        ownerCoadminUserId_chicagoDate: {
          ownerCoadminUserId: integration.ownerCoadminUserId,
          chicagoDate
        }
      }
    });
    if (existing) {
      if (existing.winnerCrmContactId && !existing.telegramMessageId) {
        await this.outbox.enqueueEngagementJob({
          workspaceId: integration.workspaceId,
          ownerCoadminUserId: integration.ownerCoadminUserId,
          jobType: "ANNOUNCE_ENGAGEMENT_DAILY_DRAW",
          idempotencyKey: dailyDrawAnnounceOutboxKey(integration.ownerCoadminUserId, chicagoDate),
          payloadJson: { drawId: existing.id, chicagoDate }
        });
      }
      return;
    }
    await this.outbox.enqueueEngagementJob({
      workspaceId: integration.workspaceId,
      ownerCoadminUserId: integration.ownerCoadminUserId,
      jobType: "RUN_ENGAGEMENT_DAILY_DRAW",
      idempotencyKey: dailyDrawOutboxKey(integration.ownerCoadminUserId, chicagoDate),
      payloadJson: { chicagoDate }
    });
  }

  private async ensureDailyDrawClaimAndAnnounce(
    drawId: string,
    integration: { workspaceId: string; ownerCoadminUserId: string },
    now: Date
  ): Promise<void> {
    const draw = await this.prisma.engagementDailyDraw.findUnique({ where: { id: drawId } });
    if (!draw) return;
    if (draw.winnerCrmContactId && !draw.freeplayClaimId) {
      const grants = this.freeplay ?? new FreeplayService({ prisma: this.prisma });
      const granted = await grants.grantEngagementClaim({
        workspaceId: draw.workspaceId,
        ownerCoadminUserId: draw.ownerCoadminUserId,
        crmContactId: draw.winnerCrmContactId,
        amountCents: DAILY_DRAW_PRIZE_CENTS,
        idempotencyKey: dailyDrawFreeplayIdempotencyKey(draw.ownerCoadminUserId, draw.chicagoDate),
        source: "ENGAGEMENT_DAILY_DRAW"
      });
      await this.prisma.engagementDailyDraw.update({
        where: { id: draw.id },
        data: { freeplayClaimId: granted.claimId }
      });
    }
    if (!this.outbox || !draw.winnerCrmContactId || draw.telegramMessageId) return;
    await this.outbox.enqueueEngagementJob({
      workspaceId: integration.workspaceId,
      ownerCoadminUserId: integration.ownerCoadminUserId,
      jobType: "ANNOUNCE_ENGAGEMENT_DAILY_DRAW",
      idempotencyKey: dailyDrawAnnounceOutboxKey(integration.ownerCoadminUserId, draw.chicagoDate),
      payloadJson: { drawId: draw.id, chicagoDate: draw.chicagoDate, at: now.toISOString() }
    });
  }

  private async loadDailyDrawCandidates(
    integration: {
      id: string;
      workspaceId: string;
      ownerCoadminUserId: string;
      channelId: string | null;
    },
    client: LeaderboardTelegramClient,
    token: string,
    chicagoDate: string,
    declareAt: Date
  ): Promise<DailyDrawCandidate[]> {
    if (!integration.channelId) return [];
    const links = await this.prisma.leaderboardBotPlayerLink.findMany({
      where: {
        botIntegrationId: integration.id,
        ownerCoadminUserId: integration.ownerCoadminUserId
      },
      include: { crmContact: true }
    });
    const cooldownStart = addChicagoDays(chicagoDate, -DRAW_WINNER_COOLDOWN_DRAWS);
    const recentWins = await this.prisma.engagementDailyDraw.findMany({
      where: {
        ownerCoadminUserId: integration.ownerCoadminUserId,
        winnerCrmContactId: { not: null },
        chicagoDate: { gte: cooldownStart, lt: chicagoDate }
      },
      select: { winnerCrmContactId: true, chicagoDate: true }
    });
    const winsByContact = new Map<string, string[]>();
    for (const row of recentWins) {
      if (!row.winnerCrmContactId) continue;
      const list = winsByContact.get(row.winnerCrmContactId) ?? [];
      list.push(row.chicagoDate);
      winsByContact.set(row.winnerCrmContactId, list);
    }
    const awards = await this.prisma.referralMilestoneAward.findMany({
      where: {
        milestoneCode: "FIRST_10",
        status: "ACTIVE",
        awardedAt: { lt: declareAt },
        referral: { ownerCoadminUserId: integration.ownerCoadminUserId }
      },
      include: { referral: true }
    });
    const referralWeightByContact = new Map<string, { weight: number; activeCount: number }>();
    for (const award of awards) {
      const weight = drawReferralWeightAtDeclaration(award.awardedAt, declareAt);
      const crmContactId = award.referral.referrerCrmContactId;
      const current = referralWeightByContact.get(crmContactId) ?? { weight: 0, activeCount: 0 };
      referralWeightByContact.set(crmContactId, {
        weight: current.weight + weight,
        activeCount: current.activeCount + (weight > 0 ? 1 : 0)
      });
    }
    const candidates: DailyDrawCandidate[] = [];
    for (const link of links) {
      if (isInDailyDrawWinnerCooldown(winsByContact.get(link.crmContactId) ?? [], chicagoDate)) {
        continue;
      }
      let member;
      try {
        member = await client.getChatMember(token, integration.channelId, link.telegramUserId);
      } catch {
        continue;
      }
      if (!isDailyDrawEligibleChatMember(member)) continue;
      const referral = referralWeightByContact.get(link.crmContactId) ?? { weight: 0, activeCount: 0 };
      candidates.push({
        crmContactId: link.crmContactId,
        telegramUserId: link.telegramUserId,
        displayName: link.crmContact.displayName,
        baseWeight: DRAW_BASE_WEIGHT,
        referralWeight: referral.weight,
        totalWeight: candidateDrawWeight(referral.weight),
        activeReferralCount: referral.activeCount
      });
    }
    return candidates;
  }

  private async declarationAnchorDates(ownerCoadminUserId: string): Promise<readonly string[]> {
    const earliestPoll = await this.prisma.engagementPoll.findFirst({
      where: { ownerCoadminUserId },
      orderBy: { chicagoDate: "asc" },
      select: { chicagoDate: true }
    });
    if (earliestPoll) return [earliestPoll.chicagoDate];
    const earliestThought = await this.prisma.engagementThoughtPost.findFirst({
      where: { ownerCoadminUserId, status: "POSTED" },
      orderBy: { chicagoDate: "asc" },
      select: { chicagoDate: true }
    });
    return declarationAnchorChicagoDates({
      pollChicagoDates: [],
      postedThoughtChicagoDates: earliestThought ? [earliestThought.chicagoDate] : []
    });
  }

  private async suppressUnsentPolls(botIntegrationId: string): Promise<void> {
    await this.prisma.engagementPoll.updateMany({
      where: {
        botIntegrationId,
        telegramMessageId: null,
        status: { in: ["SCHEDULED", "POSTING"] }
      },
      data: { status: "SCHEDULED", lastError: POLL_SUPPRESSED_BY_THOUGHT_MODE }
    });
  }

  private async ensureThoughtSlots(
    integration: {
      id: string;
      workspaceId: string;
      ownerCoadminUserId: string;
      channelId: string | null;
    },
    now: Date
  ): Promise<void> {
    const wanted = selectThoughtSlotsToEnsure(now);
    const current = wanted[0] ?? null;
    const existing = await this.prisma.engagementThoughtPost.findMany({
      where: { ownerCoadminUserId: integration.ownerCoadminUserId }
    });
    for (const post of existing) {
      if (post.status !== "SCHEDULED" && post.status !== "POSTING") continue;
      if (post.telegramMessageId) continue;
      if (!isMissedThoughtSlot(post.opensAt, current?.opensAt ?? null)) continue;
      await this.prisma.engagementThoughtPost.updateMany({
        where: { id: post.id, status: { in: ["SCHEDULED", "POSTING"] }, telegramMessageId: null },
        data: { status: "SKIPPED", lastError: "missed-slot" }
      });
    }
    for (const slot of wanted) {
      if (existing.some((post) => post.slotKey === slot.slotKey)) continue;
      const poll = await this.prisma.engagementPoll.findUnique({
        where: {
          ownerCoadminUserId_slotKey: {
            ownerCoadminUserId: integration.ownerCoadminUserId,
            slotKey: slot.slotKey
          }
        },
        select: { status: true, telegramMessageId: true, telegramPollId: true }
      });
      if (pollBlocksThoughtSlot(poll)) continue;
      try {
        await this.prisma.engagementThoughtPost.create({
          data: {
            workspaceId: integration.workspaceId,
            ownerCoadminUserId: integration.ownerCoadminUserId,
            botIntegrationId: integration.id,
            slotKey: slot.slotKey,
            opensAt: slot.opensAt,
            chicagoDate: slot.chicagoDate,
            status: "SCHEDULED",
            channelId: integration.channelId
          }
        });
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
      }
    }
  }

  private async enqueueDueThoughts(
    integration: { id: string; workspaceId: string; ownerCoadminUserId: string },
    now: Date
  ): Promise<void> {
    const current = selectThoughtSlotsToEnsure(now)[0];
    if (!current || current.opensAt.getTime() > now.getTime()) return;
    const post = await this.prisma.engagementThoughtPost.findUnique({
      where: {
        ownerCoadminUserId_slotKey: {
          ownerCoadminUserId: integration.ownerCoadminUserId,
          slotKey: current.slotKey
        }
      }
    });
    if (!post || post.status === "POSTED" || post.status === "SKIPPED" || post.status === "FAILED") return;
    if (post.status === "SCHEDULED") {
      try {
        const claimed = await this.prisma.$transaction((tx) => this.claimThoughtTx(tx, post.id, now));
        if (!claimed) return;
      } catch (error) {
        if (error instanceof Error && error.message.includes("No active engagement thoughts")) {
          await this.prisma.engagementThoughtPost.updateMany({
            where: { id: post.id, status: "SCHEDULED" },
            data: { lastError: "no-active-thoughts" }
          });
          return;
        }
        throw error;
      }
    }
    if (!this.outbox) return;
    await this.outbox.enqueueEngagementJob({
      workspaceId: integration.workspaceId,
      ownerCoadminUserId: integration.ownerCoadminUserId,
      jobType: "POST_ENGAGEMENT_THOUGHT",
      idempotencyKey: postThoughtOutboxKey(post.id),
      payloadJson: { thoughtPostId: post.id }
    });
  }

  private async claimThoughtTx(tx: Prisma.TransactionClient, postId: string, now: Date): Promise<boolean> {
    const claimed = await tx.engagementThoughtPost.updateMany({
      where: { id: postId, status: "SCHEDULED" },
      data: { status: "POSTING", lastError: null }
    });
    if (claimed.count !== 1) return false;
    const post = await tx.engagementThoughtPost.findUnique({ where: { id: postId } });
    if (!post) return false;
    const drawn = await this.drawNextThoughtTx(tx, post.ownerCoadminUserId, post.workspaceId, now);
    await tx.engagementThoughtPost.update({
      where: { id: postId },
      data: {
        thoughtId: drawn.thought.id,
        cycleId: drawn.cycleId,
        thoughtText: drawn.thought.text,
        category: drawn.thought.category
      }
    });
    return true;
  }

  private async drawNextThoughtTx(
    tx: Prisma.TransactionClient,
    ownerCoadminUserId: string,
    workspaceId: string,
    now: Date
  ): Promise<{ cycleId: string; thought: { id: string; text: string; category: string } }> {
    const active = await tx.engagementThought.findMany({ where: { active: true } });
    if (active.length === 0) throw new Error("No active engagement thoughts");
    let cycle = await this.ensureOpenThoughtCycleTx(tx, ownerCoadminUserId, workspaceId, now, active);
    for (let attempt = 0; attempt < active.length + 2; attempt += 1) {
      const item = await tx.$queryRaw<Array<{ id: string; thoughtId: string; cycleId: string }>>`
        SELECT id, thought_id AS "thoughtId", cycle_id AS "cycleId"
        FROM engagement_thought_cycle_items
        WHERE cycle_id = ${cycle.id}::uuid AND used_at IS NULL
        ORDER BY draw_order ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      `;
      const chosen = item[0];
      if (!chosen) {
        const unused = await tx.engagementThoughtCycleItem.count({ where: { cycleId: cycle.id, usedAt: null } });
        if (unused > 0) throw new Error("Engagement thought draw contended");
        await tx.engagementThoughtCycle.updateMany({
          where: { id: cycle.id, exhaustedAt: null },
          data: { exhaustedAt: now }
        });
        cycle = await this.ensureOpenThoughtCycleTx(tx, ownerCoadminUserId, workspaceId, now, active);
        continue;
      }
      const marked = await tx.engagementThoughtCycleItem.updateMany({
        where: { id: chosen.id, usedAt: null },
        data: { usedAt: now }
      });
      if (marked.count !== 1) throw new Error("Engagement thought already drawn");
      const thought = active.find((row) => row.id === chosen.thoughtId);
      if (!thought) continue;
      const remaining = await tx.engagementThoughtCycleItem.count({
        where: { cycleId: chosen.cycleId, usedAt: null }
      });
      if (remaining === 0) {
        await tx.engagementThoughtCycle.update({
          where: { id: chosen.cycleId },
          data: { exhaustedAt: now }
        });
      }
      return { cycleId: chosen.cycleId, thought };
    }
    throw new Error("Failed to draw an engagement thought");
  }

  private async ensureOpenThoughtCycleTx(
    tx: Prisma.TransactionClient,
    ownerCoadminUserId: string,
    workspaceId: string,
    now: Date,
    active: Array<{ id: string }>
  ) {
    const open = await tx.engagementThoughtCycle.findFirst({
      where: { ownerCoadminUserId, exhaustedAt: null },
      orderBy: { cycleNumber: "desc" }
    });
    if (open) {
      const unused = await tx.engagementThoughtCycleItem.count({ where: { cycleId: open.id, usedAt: null } });
      if (unused > 0) return open;
      await tx.engagementThoughtCycle.updateMany({
        where: { id: open.id, exhaustedAt: null },
        data: { exhaustedAt: now }
      });
    }
    try {
      return await this.createThoughtCycleTx(tx, ownerCoadminUserId, workspaceId, now, active);
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const raced = await tx.engagementThoughtCycle.findFirst({
        where: { ownerCoadminUserId, exhaustedAt: null },
        orderBy: { cycleNumber: "desc" }
      });
      if (!raced) throw error;
      return raced;
    }
  }

  private async createThoughtCycleTx(
    tx: Prisma.TransactionClient,
    ownerCoadminUserId: string,
    workspaceId: string,
    now: Date,
    active: Array<{ id: string }>
  ) {
    const recent = await tx.engagementThoughtPost.findMany({
      where: { ownerCoadminUserId, status: "POSTED", thoughtId: { not: null } },
      orderBy: { postedAt: "desc" },
      take: THOUGHT_REPEAT_LOOKBACK,
      select: { thoughtId: true }
    });
    const last = await tx.engagementThoughtCycle.findFirst({
      where: { ownerCoadminUserId },
      orderBy: { cycleNumber: "desc" }
    });
    const cycle = await tx.engagementThoughtCycle.create({
      data: {
        workspaceId,
        ownerCoadminUserId,
        cycleNumber: (last?.cycleNumber ?? 0) + 1,
        shuffledAt: now
      }
    });
    const ordered = orderThoughtCycle(
      active,
      recent
        .map((row) => row.thoughtId)
        .filter((id): id is string => Boolean(id))
        .reverse(),
      () => this.rng.nextInt(1_000_000) / 1_000_000
    );
    await tx.engagementThoughtCycleItem.createMany({
      data: ordered.map((thought, drawOrder) => ({
        cycleId: cycle.id,
        thoughtId: thought.id,
        drawOrder
      }))
    });
    return cycle;
  }

  public async completeThoughtPost(
    postId: string,
    client: LeaderboardTelegramClient,
    token: string
  ): Promise<void> {
    const post = await this.prisma.engagementThoughtPost.findUnique({ where: { id: postId } });
    if (!post) return;
    if (!post.telegramMessageId) {
      if (!post.channelId || !post.thoughtText) return;
      const sent = await client.sendMessage(token, post.channelId, formatThoughtMessage(post.thoughtText));
      await this.prisma.engagementThoughtPost.updateMany({
        where: { id: postId, telegramMessageId: null },
        data: {
          telegramMessageId: String(sent.messageId),
          status: "POSTED",
          postedAt: new Date(),
          lastError: null
        }
      });
    } else if (post.status !== "POSTED") {
      await this.prisma.engagementThoughtPost.updateMany({
        where: { id: postId, status: { not: "POSTED" } },
        data: { status: "POSTED", postedAt: post.postedAt ?? new Date() }
      });
    }
    const posted = await this.prisma.engagementThoughtPost.findUnique({ where: { id: postId } });
    if (!posted?.channelId || !posted.telegramMessageId) return;
    await this.pruneExcessVisibleThoughts({
      ownerCoadminUserId: posted.ownerCoadminUserId,
      channelId: posted.channelId,
      client,
      token
    });
  }

  private async pruneExcessVisibleThoughts(input: {
    readonly ownerCoadminUserId: string;
    readonly channelId: string;
    readonly client: LeaderboardTelegramClient;
    readonly token: string;
  }): Promise<void> {
    const visible = await this.prisma.engagementThoughtPost.findMany({
      where: {
        ownerCoadminUserId: input.ownerCoadminUserId,
        channelId: input.channelId,
        telegramMessageId: { not: null },
        telegramDeletedAt: null
      },
      select: {
        id: true,
        channelId: true,
        telegramMessageId: true,
        postedAt: true,
        telegramDeletedAt: true
      }
    });
    const candidates = visible.flatMap((row) => {
      if (!row.channelId || !row.telegramMessageId) return [];
      return [
        {
          id: row.id,
          channelId: row.channelId,
          telegramMessageId: row.telegramMessageId,
          postedAt: row.postedAt,
          telegramDeletedAt: row.telegramDeletedAt
        }
      ];
    });
    for (const old of selectThoughtMessagesToPrune(candidates)) {
      const deleted = await this.deleteChannelMessageBestEffort(
        input.client,
        input.token,
        old.channelId,
        Number(old.telegramMessageId)
      );
      if (deleted) {
        await this.prisma.engagementThoughtPost.updateMany({
          where: { id: old.id, telegramMessageId: old.telegramMessageId, telegramDeletedAt: null },
          data: { telegramDeletedAt: new Date(), deleteError: null }
        });
      } else {
        await this.prisma.engagementThoughtPost.updateMany({
          where: { id: old.id, telegramMessageId: old.telegramMessageId, telegramDeletedAt: null },
          data: { deleteError: "telegram-delete-failed" }
        });
      }
    }
  }

  public async planPollChannelCleanup(ownerCoadminUserId: string): Promise<PollCleanupPlan & { readonly ownerCoadminUserId: string }> {
    const integration = await this.prisma.leaderboardBotIntegration.findUnique({
      where: { ownerCoadminUserId }
    });
    const polls = await this.prisma.engagementPoll.findMany({
      where: { ownerCoadminUserId },
      select: {
        id: true,
        ownerCoadminUserId: true,
        botIntegrationId: true,
        channelId: true,
        telegramHeaderMessageId: true,
        telegramMessageId: true,
        headerChannelDeletedAt: true,
        pollChannelDeletedAt: true
      }
    });
    const plan = planPollMessageCleanup(
      polls.map((poll) => ({
        ...poll,
        integrationChannelId: integration?.channelId ?? null,
        integrationDisconnectedAt: integration?.disconnectedAt ?? null
      }))
    );
    return { ownerCoadminUserId, ...plan };
  }

  public async executePollChannelCleanup(input: {
    readonly ownerCoadminUserId: string;
    readonly client: LeaderboardTelegramClient;
    readonly token: string;
    readonly confirmed: boolean;
  }): Promise<{ readonly deleted: number; readonly failed: number }> {
    if (!input.confirmed) {
      throw new Error("Poll channel cleanup requires confirmed: true");
    }
    const plan = await this.planPollChannelCleanup(input.ownerCoadminUserId);
    let deleted = 0;
    let failed = 0;
    for (const message of plan.deleteMessages) {
      const ok = await this.deleteChannelMessageBestEffort(
        input.client,
        input.token,
        message.channelId,
        Number(message.messageId)
      );
      const data =
        message.kind === "header"
          ? ok
            ? { headerChannelDeletedAt: new Date(), cleanupLastError: null }
            : { cleanupLastError: `header:${message.messageId}` }
          : ok
            ? { pollChannelDeletedAt: new Date(), cleanupLastError: null }
            : { cleanupLastError: `poll:${message.messageId}` };
      await this.prisma.engagementPoll.update({ where: { id: message.pollId }, data });
      if (ok) deleted += 1;
      else failed += 1;
    }
    return { deleted, failed };
  }
}

export async function runEngagementSweepSafely(
  service: Pick<EngagementService, "sweep">,
  log: { info: (obj: unknown, msg?: string) => void; error: (obj: unknown, msg?: string) => void }
): Promise<void> {
  try {
    await service.sweep();
    log.info({}, "Engagement sweep completed");
  } catch (error) {
    log.error({ err: error }, "Engagement sweep failed");
  }
}

export function pollIdFromOutboxPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const pollId = (payload as { pollId?: unknown }).pollId;
  return typeof pollId === "string" ? pollId : null;
}

export function thoughtPostIdFromOutboxPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const thoughtPostId = (payload as { thoughtPostId?: unknown }).thoughtPostId;
  return typeof thoughtPostId === "string" ? thoughtPostId : null;
}

export function dailyResultIdFromOutboxPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const id = (payload as { dailyResultId?: unknown }).dailyResultId;
  return typeof id === "string" ? id : null;
}

export function chicagoDateFromOutboxPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const chicagoDate = (payload as { chicagoDate?: unknown }).chicagoDate;
  return typeof chicagoDate === "string" ? chicagoDate : null;
}

export function drawIdFromOutboxPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const id = (payload as { drawId?: unknown }).drawId;
  return typeof id === "string" ? id : null;
}

function isPollAlreadyClosedError(error: unknown): boolean {
  return (
    error instanceof LeaderboardTelegramApiError &&
    /already been closed|POLL_CLOSED|poll_closed/i.test(error.description)
  );
}

function isTelegramMessageMissingError(error: unknown): boolean {
  return (
    error instanceof LeaderboardTelegramApiError &&
    /message to delete not found|message can't be deleted|MESSAGE_ID_INVALID/i.test(error.description)
  );
}
