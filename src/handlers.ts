import type { Comment, Context, MenuItemOnPressEvent, Post, TriggerContext } from '@devvit/public-api';
import type { AppInstall, AppUpgrade, CommentSubmit, CommentUpdate, ModAction, PostSubmit, PostUpdate } from '@devvit/protos';
import { getValidatedSettings, hasEnabledActionOrNotification, parseExcludedMods } from './settings.js';
import {
  ensureLegacyUsersMigrated,
  getLeaderboard,
  getModerators,
  incrementUserMentionCount,
  markContentSeen,
  storeModerators,
} from './storage.js';
import { formatMods, sendMentionNotifications, truncateText } from './notifications.js';
import { logger } from './logger.js';

const IGNORED_AUTHORS = new Set(["automoderator", "mod-mentions"]);
const MODLIST_CHANGE_ACTIONS = new Set([
  "acceptmoderatorinvite",
  "addmoderator",
  "removemoderator",
  "reordermoderators",
]);
const REPORT_REASON_MAX_LENGTH = 100;
const ACTION_ATTEMPTS = 2;
const ACTION_RETRY_DELAY_MS = 1000;
const USERNAME_PREFIX_REGEX = /(^|[^a-zA-Z0-9_/-])\/?u\//i;

/**
 * Checks post for moderator mentions
 * @param event A PostSubmit or PostUpdate object
 * @param context A TriggerContext object
 */
export async function onPostEvent(event: PostSubmit | PostUpdate, context: TriggerContext) {
  const authorName = event.author?.name;
  if (!authorName) {
    throw new Error('Missing authorName in onPostEvent');
  }

  if (IGNORED_AUTHORS.has(authorName.toLowerCase())) {
    return;
  }

  const post = event.post;
  if (!post) {
    throw new Error('Missing post in onPostEvent');
  }

  if (post.deleted) {
    return;
  }

  const text = `${post.title ?? ""} ${post.selftext ?? ""}`;
  await checkModMention(post.id, authorName, text, context);
}

/**
 * Checks comment for moderator mentions
 * @param event A CommentSubmit or CommentUpdate object
 * @param context A TriggerContext object
 */
export async function onCommentEvent(event: CommentSubmit | CommentUpdate, context: TriggerContext) {
  const authorName = event.author?.name;
  if (!authorName) {
    throw new Error('Missing authorName in onCommentEvent');
  }

  if (IGNORED_AUTHORS.has(authorName.toLowerCase())) {
    return;
  }

  const comment = event.comment;
  if (!comment) {
    throw new Error('Missing comment in onCommentEvent');
  }

  if (comment.deleted) {
    return;
  }

  await checkModMention(comment.id, authorName, comment.body ?? "", context);
}

/**
 * Checks content for moderator mentions and performs actions and
 * sends notifications according to the installation's app settings
 * @param id Reddit post or comment ID (with 't1_' or 't3_' prefix)
 * @param authorName Author username of the post or comment
 * @param text Combined text to inspect for mentions
 * @param context A TriggerContext object
 */
async function checkModMention(id: string, authorName: string, text: string, context: TriggerContext) {
  const settings = await getValidatedSettings(context);
  if (!hasEnabledActionOrNotification(settings)) {
    logger.mention.warn('No actions or notifications are enabled in app configuration; skipping');
    return;
  }

  // Normalize Markdown backslash escapes for username characters (e.g. the\_danish\_dane)
  const normalizedText = text.replace(/\\([_/-])/g, "$1");

  // Fast path: when u/ prefix is required, skip Redis and regex work if no u/ prefix appears
  if (settings.requirePrefix && !USERNAME_PREFIX_REGEX.test(normalizedText)) {
    return;
  }

  // Get cached modlist (refreshing directly if empty or expired)
  let moderators = await getModerators(context);
  if (!moderators) {
    logger.modlist.info('Cached modlist is empty or expired, refreshing...');
    moderators = await refreshModerators(context);
  }

  // Optionally ignore mentions authored by subreddit moderators
  const authorLower = authorName.toLowerCase();
  if (
    settings.ignoreMods &&
    moderators.some((moderator) => moderator.toLowerCase() === authorLower)
  ) {
    logger.mention.debug(`Ignoring ${id} by moderator u/${authorName}`);
    return;
  }

  // Build watch list excluding configured mods, system accounts, and self-mentions
  const excludedModsSet = parseExcludedMods(settings.excludedMods);
  excludedModsSet.add('mod-mentions');
  excludedModsSet.add('automoderator');
  excludedModsSet.add(authorLower);

  const modWatchList = moderators.filter(
    (moderator) => !excludedModsSet.has(moderator.toLowerCase())
  );

  if (!modWatchList.length) {
    logger.mention.debug(
      `All moderators are excluded for ${id}: ${Array.from(excludedModsSet).join(', ')}`
    );
    return;
  }

  const mentionedMods = findMentionedModerators(normalizedText, modWatchList, settings.requirePrefix);
  if (mentionedMods.length === 0) {
    return;
  }

  // Ensure any pre-existing legacy hash data is migrated before dedup/increment
  await ensureLegacyUsersMigrated(context);

  // Atomically claim content ID to avoid repeated triggers from edits or concurrent events
  const isNewMention = await markContentSeen(id, context);
  if (!isNewMention) {
    logger.mention.debug(`${id} by u/${authorName} already tracked; skipping`);
    return;
  }

  let object: Post | Comment;
  let type: "post" | "comment";
  if (id.startsWith("t3_")) {
    object = await context.reddit.getPostById(id);
    type = "post";
  } else {
    object = await context.reddit.getCommentById(id);
    type = "comment";
  }

  const resolvedAuthor =
    object.authorName && object.authorName !== "[deleted]" ? object.authorName : authorName;
  const formattedMods = formatMods(mentionedMods, "reddit");
  const isPlural = mentionedMods.length > 1;
  const actionReason = truncateText(
    `Mentions moderator${isPlural ? "s" : ""} ${formattedMods}`,
    REPORT_REASON_MAX_LENGTH
  );

  logger.mention.info(`${object.id} by u/${resolvedAuthor} mentions ${formattedMods}`);

  // Atomically increment user's all-time mention count in Redis
  const mentionCount = await incrementUserMentionCount(resolvedAuthor, context);
  if (mentionCount > 1) {
    logger.mention.info(
      `u/${resolvedAuthor} has mentioned r/${object.subredditName} ` +
      `moderators ${mentionCount.toLocaleString()} times`
    );
  }

  // Execute enabled moderation actions
  if (settings.reportContent) {
    await context.reddit
      .report(object, { reason: actionReason })
      .then(() => logger.action.info(`Reported ${object.id}`))
      .catch((e) => logger.action.error(`Error reporting ${object.id}`, e));
  }

  if (settings.lockContent) {
    await object
      .lock()
      .then(() => logger.action.info(`Locked ${object.id}`))
      .catch((e) => logger.action.error(`Error locking ${object.id}`, e));
  }

  if (settings.removeContent) {
    await retryAction({ past: "Removed", gerund: "removing" }, object.id, () => object.remove());
  } else if (settings.filterContent) {
    await retryAction({ past: "Filtered", gerund: "filtering" }, object.id, () =>
      object.filter({ reason: actionReason })
    );
  }

  // Send enabled notifications (Modmail, Slack, Discord)
  await sendMentionNotifications(
    {
      id: object.id,
      type,
      authorName: resolvedAuthor,
      subredditName: object.subredditName,
      subredditId: object.subredditId,
      permalink: `https://www.reddit.com${object.permalink}`,
      ...('title' in object ? { title: object.title } : {}),
      body: object.body,
      mentionedMods,
      mentionCount,
    },
    settings,
    context
  );
}

/**
 * Generates leaderboard for users with most moderator mentions
 * and sends message to subreddit via Modmail
 * @param _event A MenuItemOnPressEvent object
 * @param context A Context object
 */
export async function generateLeaderboard(_event: MenuItemOnPressEvent, context: Context) {
  const currentUser = await context.reddit.getCurrentUsername();
  logger.app.info(`u/${currentUser} requested the leaderboard`);

  await ensureLegacyUsersMigrated(context);

  const { topUsers, totalUsers } = await getLeaderboard(context, 10);
  if (!topUsers.length) {
    logger.app.warn('Unable to generate leaderboard. No users tracked yet.');
    context.ui.showToast({
      appearance: "neutral",
      text: "No users tracked yet, unable to generate leaderboard!",
    });
    return;
  }

  // Generate Top 10 table
  let table = "|**Rank**|**Username**|**Count**|\n" +
              "|--:|:--|:--|\n";
  for (let i = 0; i < topUsers.length; i++) {
    table += `|${i + 1}|u/${topUsers[i][0]}|${topUsers[i][1].toLocaleString()}|\n`;
  }

  // Send via Modmail
  const subreddit = await context.reddit.getCurrentSubreddit();
  const body =
    `**Most Moderator Mentions in r/${subreddit.name}**\n\n` +
    `${table}\n` +
    `Tracking ${totalUsers.toLocaleString()} ${totalUsers === 1 ? "user" : "users"} in r/${subreddit.name}. ` +
    `Requested by u/${currentUser}.\n\n` +
    `*Report generated by [Moderator Mentions](https://developers.reddit.com/apps/mod-mentions). ` +
    `Configure settings [here](https://developers.reddit.com/r/${subreddit.name}/apps/mod-mentions).*`;

  await context.reddit.modMail
    .createModInboxConversation({
      subredditId: subreddit.id,
      subject: "Moderator Mentions Leaderboard",
      bodyMarkdown: body,
    })
    .then(() => {
      logger.notify.info('Sent modmail with leaderboard');
      context.ui.showToast({
        appearance: 'success',
        text: 'Check Modmail for the leaderboard!',
      });
    })
    .catch((e) => {
      logger.notify.error("Error sending leaderboard modmail", e);
      context.ui.showToast({
        appearance: 'neutral',
        text: 'Error generating leaderboard!',
      });
    });
}

/**
 * Cache modlist during app install or upgrade
 * @param _event An AppInstall or AppUpgrade object
 * @param context A TriggerContext object
 */
export async function onAppChanged(_event: AppInstall | AppUpgrade, context: TriggerContext) {
  try {
    await refreshModerators(context);
    logger.app.info("Refreshed cached modlist on app change");
  } catch (e) {
    logger.app.error("Error refreshing cached modlist on app change", e);
  }
  await ensureLegacyUsersMigrated(context);
}

/**
 * Update cached modlist on modlist change
 * @param event A ModAction object
 * @param context A TriggerContext object
 */
export async function onModAction(event: ModAction, context: TriggerContext) {
  const action = event.action;
  if (!action) {
    throw new Error(`Missing action in onModAction`);
  }
  if (MODLIST_CHANGE_ACTIONS.has(action)) {
    try {
      await refreshModerators(context);
      logger.modlist.info(`Refreshed cached modlist on ${action}`);
    } catch (e) {
      logger.modlist.error(`Error refreshing cached modlist on ${action}`, e);
    }
  }
}

/**
 * Return all moderators from `modWatchList` mentioned in `text`.
 * Requires exact username boundaries (e.g. `u/spez` does not match `u/spez_bot` or `u/spez-bot`).
 */
function findMentionedModerators(
  text: string,
  modWatchList: string[],
  requirePrefix: boolean
): string[] {
  return modWatchList.filter((moderator) => {
    const search = (requirePrefix ? "" : "?") + escapeRegExp(moderator);
    const regex = new RegExp(`(^|[^a-zA-Z0-9_\\/-])(\\/?u\\/)${search}($|[^a-zA-Z0-9_\\/-])`, "i");
    return regex.test(text);
  });
}

/**
 * Refresh cached subreddit modlist.
 * Overwrites Redis only after a successful fetch so failed refreshes preserve the previous cache.
 * @param context A TriggerContext object
 * @returns A Promise resolving to the refreshed array of moderator usernames
 */
async function refreshModerators(context: TriggerContext): Promise<string[]> {
  const startTime = Date.now();
  const subreddit = await context.reddit.getCurrentSubreddit();
  const moderators: string[] = [];
  try {
    for await (const moderator of subreddit.getModerators({ pageSize: 500 })) {
      moderators.push(moderator.username);
    }
  } catch (err) {
    const elapsedMs = Date.now() - startTime;
    throw new Error(
      `Error fetching modlist for r/${subreddit.name} after ${elapsedMs}ms (${moderators.length} fetched): ${err}`
    );
  }
  if (!moderators.length) {
    throw new Error(`Fetched modlist for r/${subreddit.name} is empty, skipping cache update`);
  }
  moderators.push(`${subreddit.name}-ModTeam`); // Include subreddit team account
  await storeModerators(moderators, context);
  return moderators;
}

/**
 * Pause execution for specified milliseconds
 * @param ms Milliseconds to sleep
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Execute a moderation action, retrying once after a short delay on transient failure
 */
async function retryAction(
  verb: { past: string; gerund: string },
  id: string,
  action: () => Promise<void>
): Promise<void> {
  for (let attempt = 1; attempt <= ACTION_ATTEMPTS; attempt++) {
    try {
      await action();
      logger.action.info(`${verb.past} ${id}`);
      return;
    } catch (e) {
      logger.action.error(
        `Error ${verb.gerund} ${id} (attempt ${attempt}/${ACTION_ATTEMPTS})`,
        e
      );
      if (attempt < ACTION_ATTEMPTS) {
        await sleep(ACTION_RETRY_DELAY_MS);
      }
    }
  }
}

/**
 * Escape special regular expression characters in a string
 * @param text Input string
 * @returns Escaped string safe for use in RegExp
 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
