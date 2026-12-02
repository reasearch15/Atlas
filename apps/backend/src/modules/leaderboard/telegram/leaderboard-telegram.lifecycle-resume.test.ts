import { describe, expect, it, vi } from "vitest";
import { LeaderboardTelegramOutboxService } from "./leaderboard-telegram.outbox";
import { LeaderboardTelegramProcessor } from "./leaderboard-telegram.processor";
import type { LeaderboardTelegramClient } from "./leaderboard-telegram.client";
import { createMemoryPrisma } from "./leaderboard-telegram.test-harness";

describe("retired leaderboard membership jobs", () => {
  it.each(["QUEUED", "RETRY_SCHEDULED"])("cancels a stale %s wake before accessing Telegram", async (status) => {
    const prisma = createMemoryPrisma();
    const id = crypto.randomUUID();
    prisma._state.outbox.push({ id, jobType: "VERIFY_MEMBERSHIP", status, attemptCount: 0 });
    const outbox = new LeaderboardTelegramOutboxService(prisma as never);
    const getChatMember = vi.fn().mockRejectedValue(new Error("Telegram unavailable"));
    const processor = new LeaderboardTelegramProcessor({
      prisma: prisma as never,
      encryptionKey: "unused",
      client: { getChatMember } as unknown as LeaderboardTelegramClient,
      outbox
    });

    await processor.processJob(id);
    await processor.processJob(id);

    expect(prisma._state.outbox[0]).toMatchObject({ status: "CANCELLED", attemptCount: 1 });
    expect(getChatMember).not.toHaveBeenCalled();
  });
});
