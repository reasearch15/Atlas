import { VISIBLE_THOUGHT_LIMIT } from "./engagement.constants";

export interface VisibleThoughtRef {
  readonly id: string;
  readonly channelId: string;
  readonly telegramMessageId: string;
  readonly postedAt: Date | null;
  readonly telegramDeletedAt: Date | null;
}

/**
 * Oldest still-visible thought messages beyond `keepLimit`.
 * Only refs the caller loaded from engagement_thought_posts are returned.
 */
export function selectThoughtMessagesToPrune<T extends VisibleThoughtRef>(
  posts: readonly T[],
  keepLimit: number = VISIBLE_THOUGHT_LIMIT
): T[] {
  if (keepLimit < 0) {
    throw new Error(`keepLimit must be >= 0, got ${keepLimit}`);
  }
  const visible = posts.filter(
    (post) => Boolean(post.channelId) && Boolean(post.telegramMessageId) && post.telegramDeletedAt == null
  );
  const sorted = [...visible].sort((a, b) => {
    const aTime = a.postedAt?.getTime() ?? 0;
    const bTime = b.postedAt?.getTime() ?? 0;
    if (aTime !== bTime) return aTime - bTime;
    return a.id.localeCompare(b.id);
  });
  if (sorted.length <= keepLimit) return [];
  return sorted.slice(0, sorted.length - keepLimit);
}
