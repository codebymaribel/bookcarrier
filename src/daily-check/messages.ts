/**
 * Every text the daily check sends the owner itself, in one place. Plain text on purpose (no
 * parse_mode), so a title with `_`, `*` or `[` can never break the message. The delivery texts live
 * in `src/fanfic/messages.ts` because the pipeline sends them.
 */
export const messages = {
  /** Feature 6, R7.1 */
  completeUnfollowed: (title: string) => `“${title}” is complete, so I'm no longer following it.`,
  /** Feature 6, R8.1, R8.3 */
  noLongerOnAo3: (title: string) =>
    `“${title}” is no longer on AO3, so I'm no longer following it. The copy on your Kindle stays.`,
} as const;
