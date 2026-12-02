import type { PrizeMembershipStatus } from "./leaderboard.types";

export interface EligibilityCandidateView {
  readonly crmContactId: string;
  readonly leaderboardRank: number;
  readonly totalPoints: number;
  readonly membershipStatus: PrizeMembershipStatus;
  readonly verificationSource?: string | null;
  readonly ineligibilityReason?: string | null;
}

export interface SelectedPrizeWinner {
  readonly prizeRank: 1 | 2 | 3;
  readonly leaderboardRank: number;
  readonly crmContactId: string;
  readonly totalPoints: number;
}

/** Preserve independent manual exclusions and ignore legacy subscription decisions. */
export function isLeaderboardPrizeEligible(candidate: EligibilityCandidateView): boolean {
  return candidate.membershipStatus !== "NOT_ELIGIBLE" ||
    candidate.verificationSource === "TELEGRAM_BOT_API" ||
    /^not[ _-]?subscribed\b/i.test((candidate.ineligibilityReason ?? "").trim());
}

export function selectPrizeWinnersFromEligibility(
  candidates: readonly EligibilityCandidateView[]
): SelectedPrizeWinner[] {
  const ranks = [1, 2, 3] as const;
  return candidates.filter(isLeaderboardPrizeEligible)
    .sort((a, b) => a.leaderboardRank - b.leaderboardRank)
    .slice(0, ranks.length)
    .map(({ leaderboardRank, crmContactId, totalPoints }, index) => ({
      prizeRank: ranks[index]!,
      leaderboardRank,
      crmContactId,
      totalPoints
    }));
}
