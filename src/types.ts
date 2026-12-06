/**
 * App installation settings
 */
export type Settings = {
  /** Ignore mentions of these moderators */
  excludedMods: string;
  /** Mentions must contain the u/ prefix */
  requirePrefix: boolean;
  /** Ignore mentions authored by subreddit moderators */
  ignoreMods: boolean;
  /** Enable content reporting */
  reportContent: boolean;
  /** Enable content filtering to ModQueue */
  filterContent: boolean;
  /** Enable content locking */
  lockContent: boolean;
  /** Enable content removal */
  removeContent: boolean;
  /** Enable modmail notifications */
  modmailContent: boolean;
  /** Route Modmail notifications into the Modmail Notifications folder */
  modmailNotification: boolean;
  /** Comma-separated Slack or Discord webhook URL(s) */
  webhookURL: string;
};

/**
 * Result returned when querying the subreddit leaderboard
 */
export type LeaderboardResult = {
  /** Top users as `[username, count]` tuples sorted by count descending */
  topUsers: [string, number][];
  /** Total number of tracked users in the subreddit */
  totalUsers: number;
};
