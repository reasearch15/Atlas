export interface PollCleanupSource {
  readonly id: string;
  readonly ownerCoadminUserId: string;
  readonly botIntegrationId: string;
  readonly channelId: string | null;
  readonly telegramHeaderMessageId: string | null;
  readonly telegramMessageId: string | null;
  readonly headerChannelDeletedAt: Date | null;
  readonly pollChannelDeletedAt: Date | null;
  readonly integrationChannelId: string | null;
  readonly integrationDisconnectedAt: Date | null;
}

export interface PollCleanupMessage {
  readonly pollId: string;
  readonly ownerCoadminUserId: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly kind: "header" | "poll";
}

export interface PollCleanupPlan {
  readonly deleteMessages: readonly PollCleanupMessage[];
  readonly skipped: readonly { readonly pollId: string; readonly reason: string }[];
}

/**
 * Plans deletion of stored engagement poll message ids only.
 * Missing ids are skipped. Nothing is inferred or guessed.
 */
export function planPollMessageCleanup(rows: readonly PollCleanupSource[]): PollCleanupPlan {
  const deleteMessages: PollCleanupMessage[] = [];
  const skipped: { pollId: string; reason: string }[] = [];
  for (const row of rows) {
    const headerPending = Boolean(row.telegramHeaderMessageId) && row.headerChannelDeletedAt == null;
    const pollPending = Boolean(row.telegramMessageId) && row.pollChannelDeletedAt == null;
    if (!headerPending && !pollPending) {
      skipped.push({ pollId: row.id, reason: "no stored channel message ids remain" });
      continue;
    }
    if (row.integrationDisconnectedAt) {
      skipped.push({ pollId: row.id, reason: "bot integration is disconnected" });
      continue;
    }
    if (!row.channelId || !row.integrationChannelId || row.channelId !== row.integrationChannelId) {
      skipped.push({ pollId: row.id, reason: "poll channel does not match the connected integration channel" });
      continue;
    }
    if (headerPending && row.telegramHeaderMessageId) {
      deleteMessages.push({
        pollId: row.id,
        ownerCoadminUserId: row.ownerCoadminUserId,
        channelId: row.channelId,
        messageId: row.telegramHeaderMessageId,
        kind: "header"
      });
    }
    if (pollPending && row.telegramMessageId) {
      deleteMessages.push({
        pollId: row.id,
        ownerCoadminUserId: row.ownerCoadminUserId,
        channelId: row.channelId,
        messageId: row.telegramMessageId,
        kind: "poll"
      });
    }
  }
  return { deleteMessages, skipped };
}
