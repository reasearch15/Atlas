export const THOUGHT_MESSAGE_TITLE = "💭 Thought of the Moment";

export function formatThoughtMessage(text: string): string {
  return `${THOUGHT_MESSAGE_TITLE}\n\n${text.trim()}`;
}
