import { randomInt } from "node:crypto";
import { isLeaderboardPrizeEligible, type EligibilityCandidateView } from "./prize-eligibility";

export const LEADERBOARD_RANDOM_FREEPLAY_CENTS = 1_500;
export const LEADERBOARD_RANDOM_FREEPLAY_SOURCE = "LEADERBOARD_RANDOM" as const;

export function resolveLeaderboardBonusPool(
  candidates: readonly EligibilityCandidateView[]
): EligibilityCandidateView[] {
  return candidates.filter((candidate) =>
    candidate.leaderboardRank >= 4 && candidate.leaderboardRank <= 10 && isLeaderboardPrizeEligible(candidate)
  );
}

export function secureBonusCandidateIndex(candidateCount: number): number {
  if (!Number.isInteger(candidateCount) || candidateCount <= 0) throw new Error("candidateCount must be positive");
  return randomInt(candidateCount);
}

export function leaderboardRandomFreeplayIdempotencyKey(competitionId: string): string {
  return `leaderboard-random-freeplay:${competitionId}`;
}
