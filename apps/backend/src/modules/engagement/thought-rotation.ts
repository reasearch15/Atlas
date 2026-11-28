import { THOUGHT_REPEAT_LOOKBACK } from "./engagement.constants";
import { shuffleIds } from "./question-bank";

/**
 * Recently posted thought ids, oldest first. The newest id is last.
 * Returns up to `lookback` ids that are still in the active bank, newest first in the result
 * is not required — callers only need the set. Order is newest-first so tests can read it.
 */
export function recentThoughtIdsToDefer(
  recentOldestFirst: readonly string[],
  activeIds: ReadonlySet<string>,
  lookback = THOUGHT_REPEAT_LOOKBACK
): string[] {
  const deferred: string[] = [];
  for (let index = recentOldestFirst.length - 1; index >= 0 && deferred.length < lookback; index -= 1) {
    const id = recentOldestFirst[index];
    if (!id || !activeIds.has(id) || deferred.includes(id)) continue;
    deferred.push(id);
  }
  return deferred;
}

/**
 * Shuffle the active bank. Thoughts posted at the end of the previous cycle are moved
 * to the end so the next post is not an immediate repeat. A one-thought bank repeats.
 * If every remaining thought is inside the guard, the plain shuffle is used.
 */
export function orderThoughtCycle<T extends { readonly id: string }>(
  active: readonly T[],
  recentOldestFirst: readonly string[] = [],
  random: () => number = Math.random,
  lookback = THOUGHT_REPEAT_LOOKBACK
): T[] {
  const shuffled = shuffleIds(active, random);
  if (shuffled.length <= 1) return shuffled;
  const activeIds = new Set(shuffled.map((item) => item.id));
  const guard = Math.min(lookback, shuffled.length - 1);
  const deferredIds = recentThoughtIdsToDefer(recentOldestFirst, activeIds, guard);
  if (deferredIds.length === 0) return shuffled;
  const deferred = new Set(deferredIds);
  const front = shuffled.filter((item) => !deferred.has(item.id));
  if (front.length === 0) return shuffled;
  const back = deferredIds
    .map((id) => shuffled.find((item) => item.id === id))
    .filter((item): item is T => item != null);
  return [...front, ...back];
}
