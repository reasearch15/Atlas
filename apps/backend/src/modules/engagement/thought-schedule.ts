import { listSlotsInRange, type EngagementSlot } from "./engagement.schedule";

const LOOKBACK_MS = 36 * 60 * 60 * 1000;
const LOOKAHEAD_MS = 36 * 60 * 60 * 1000;

/**
 * Only the slot that is current now, plus slots that have not opened yet.
 * Older missed slots are omitted so a restart cannot replay a backlog of thoughts.
 */
export function selectThoughtSlotsToEnsure(now: Date, lookaheadMs = LOOKAHEAD_MS): EngagementSlot[] {
  const slots = listSlotsInRange(new Date(now.getTime() - LOOKBACK_MS), new Date(now.getTime() + lookaheadMs));
  const opened = slots
    .filter((slot) => slot.opensAt.getTime() <= now.getTime())
    .sort((a, b) => b.opensAt.getTime() - a.opensAt.getTime());
  const current = opened[0] ?? null;
  const upcoming = slots.filter(
    (slot) => slot.opensAt.getTime() > now.getTime() && slot.opensAt.getTime() <= now.getTime() + lookaheadMs
  );
  return current ? [current, ...upcoming] : upcoming;
}

export function currentThoughtSlot(now: Date): EngagementSlot | null {
  return selectThoughtSlotsToEnsure(now)[0] ?? null;
}

export function isMissedThoughtSlot(slotOpensAt: Date, currentOpensAt: Date | null): boolean {
  if (!currentOpensAt) return false;
  return slotOpensAt.getTime() < currentOpensAt.getTime();
}

export interface SlotPollRef {
  readonly status: string;
  readonly telegramMessageId: string | null;
  readonly telegramPollId: string | null;
}

export interface SlotThoughtRef {
  readonly status: string;
}

/** A poll already delivered for this slot. Thought mode must not add a second post. */
export function pollBlocksThoughtSlot(poll: SlotPollRef | null | undefined): boolean {
  if (!poll) return false;
  if (poll.telegramMessageId || poll.telegramPollId) return true;
  return poll.status === "OPEN" || poll.status === "CLOSING" || poll.status === "CLOSED" || poll.status === "SETTLED";
}

/** A thought is already claimed or delivered. Poll rollback must not post over it. */
export function thoughtBlocksPollSlot(thought: SlotThoughtRef | null | undefined): boolean {
  if (!thought) return false;
  return thought.status === "POSTING" || thought.status === "POSTED";
}
