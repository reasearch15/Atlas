import { describe, expect, it } from "vitest";
import { selectPrizeWinnersFromEligibility, type EligibilityCandidateView } from "./prize-eligibility";

const candidate = (leaderboardRank: number, membershipStatus: EligibilityCandidateView["membershipStatus"]) => ({
  leaderboardRank,
  crmContactId: String(leaderboardRank),
  totalPoints: 100 - leaderboardRank,
  membershipStatus
});

describe("cash-prize eligibility", () => {
  it("preserves frozen order for unresolved and formerly excluded channel members", () => {
    const winners = selectPrizeWinnersFromEligibility([
      candidate(4, "ELIGIBLE"),
      { ...candidate(2, "NOT_ELIGIBLE"), verificationSource: "TELEGRAM_BOT_API" },
      candidate(3, "PENDING_REVIEW"),
      { ...candidate(1, "NOT_ELIGIBLE"), ineligibilityReason: "NOT_SUBSCRIBED" }
    ]);
    expect(winners.map(({ leaderboardRank, prizeRank }) => [leaderboardRank, prizeRank])).toEqual([
      [1, 1], [2, 2], [3, 3]
    ]);
  });

  it("preserves independent manual disqualifications", () => {
    const winners = selectPrizeWinnersFromEligibility([
      { ...candidate(1, "NOT_ELIGIBLE"), verificationSource: "MANUAL", ineligibilityReason: "Contest violation" },
      candidate(2, "PENDING_REVIEW")
    ]);
    expect(winners.map(({ leaderboardRank }) => leaderboardRank)).toEqual([2]);
  });
});
