/**
 * Dry-run by default. Lists stored engagement poll header and poll message ids.
 * Does not guess message ids. Does not delete poll, vote, or draw rows.
 *
 * Dry run:
 *   pnpm --filter @atlas/backend engagement:cleanup-poll-messages -- --owner <coadmin-user-id>
 *
 * Live deletion requires a separate approval and the --execute flag:
 *   pnpm --filter @atlas/backend engagement:cleanup-poll-messages -- --owner <uuid> --channel <chat-id> --message-ids <id,id> --execute
 */
import { PrismaClient } from "@prisma/client";
import { decryptSecret, type EncryptedSecret } from "@atlas/shared/session-encryption";
import { HttpLeaderboardTelegramClient } from "../../leaderboard/telegram/leaderboard-telegram.client";
import { EngagementService } from "../engagement.service";

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

function readArg(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index < 0) return undefined;
  return process.argv[index + 1];
}

async function main(): Promise<void> {
  const ownerCoadminUserId = readArg("--owner");
  if (!ownerCoadminUserId) {
    throw new Error("--owner <coadmin-user-id> is required");
  }
  const execute = hasFlag("--execute");
  const prisma = new PrismaClient();
  try {
    const service = new EngagementService(prisma);
    const plan = await service.planPollChannelCleanup(ownerCoadminUserId);
    console.log(JSON.stringify({ execute, ...plan }, null, 2));
    if (!execute) {
      console.log("Dry run only. No Telegram messages were deleted.");
      return;
    }
    const channelId = readArg("--channel");
    const approvedMessageIds = readArg("--message-ids")?.split(",") ?? [];
    if (!channelId || !approvedMessageIds.length || approvedMessageIds.some(id => !/^[1-9]\d{0,12}$/.test(id))) {
      throw new Error("Execution requires the approved channel and exact comma-separated message IDs.");
    }
    const encryptionKey = process.env.TELEGRAM_SESSION_ENCRYPTION_KEY;
    if (!encryptionKey) throw new Error("TELEGRAM_SESSION_ENCRYPTION_KEY is required");
    const integration = await prisma.leaderboardBotIntegration.findUnique({
      where: { ownerCoadminUserId }
    });
    if (!integration?.encryptedBotToken) throw new Error("Leaderboard bot integration not found for owner");
    const token = decryptSecret(integration.encryptedBotToken as unknown as EncryptedSecret, encryptionKey);
    const result = await service.executePollChannelCleanup({
      ownerCoadminUserId,
      channelId,
      approvedMessageIds,
      client: new HttpLeaderboardTelegramClient(),
      token
    });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
