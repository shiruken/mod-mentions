import { Comment, Post } from '@devvit/public-api';
import type { Context, MenuItemOnPressEvent, TriggerContext } from '@devvit/public-api';
import type { AppInstall, AppUpgrade, CommentSubmit, CommentUpdate, ModAction, PostSubmit, PostUpdate } from '@devvit/protos';
import { getValidatedSettings, hasEnabledActionOrNotification, parseWebhookURLs } from './settings.js';
import {
  ensureLegacyUsersMigrated,
  getLeaderboard,
  getModerators,
  incrementUserMentionCount,
  markContentSeen,
  storeModerators,
} from './storage.js';
import { logger } from './logger.js';

const IGNORED_AUTHORS = new Set(["automoderator", "mod-mentions"]);
const MODLIST_CHANGE_ACTIONS = new Set([
  "acceptmoderatorinvite",
  "addmoderator",
  "removemoderator",
  "reordermoderators",
]);
const TRUNCATION_SUFFIX = " [Truncated]";
const REPORT_REASON_MAX_LENGTH = 100;
const MODMAIL_BODY_MAX_LENGTH = 9000;
const SLACK_TEXT_MAX_LENGTH = 3000;
const DISCORD_CONTENT_MAX_LENGTH = 2000;
const DISCORD_FIELD_MAX_LENGTH = 1024;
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

  // Fast path: when u/ prefix is required, skip Redis and regex work if no u/ prefix appears
  if (settings.requirePrefix && !USERNAME_PREFIX_REGEX.test(text)) {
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

  // Parse excluded mods
  const excludedMods = (settings.excludedMods ?? "").replace(/(\/?u\/)|\s/g, ""); // Strip out user tags and spaces
  const excludedModsSet = new Set(
    excludedMods
      .toLowerCase()
      .split(",")
      .filter(Boolean)
  );
  excludedModsSet.add('mod-mentions');
  excludedModsSet.add('automoderator');
  excludedModsSet.add(authorLower); // Skip self-mentions

  // Identify monitored moderators
  const modWatchList = moderators.filter(
    (moderator) => !excludedModsSet.has(moderator.toLowerCase())
  );

  if (!modWatchList.length) {
    logger.mention.debug(
      `All moderators are excluded for ${id}: ${Array.from(excludedModsSet).join(', ')}`
    );
    return;
  }

  // Check if subreddit moderators are mentioned
  // - Identifies all mentioned moderators
  // - Requires exact username match (e.g. u/spez does not match u/spez_bot or u/spez-bot)
  const mentionedMods = modWatchList.filter(moderator => {
    const search = (settings.requirePrefix ? "" : "?") + escapeRegExp(moderator);
    const regex = new RegExp(`(^|[^a-zA-Z0-9_\\/-])(\\/?u\\/)${search}($|[^a-zA-Z0-9_\\/-])`, 'i');
    return regex.test(text);
  });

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
  const is_plural = mentionedMods.length > 1;
  const bodyLabel = type === "comment" ? "Comment" : "Body";
  const permalink = `https://www.reddit.com${object.permalink}`;
  const actionReason = truncateText(
    `Mentions moderator${is_plural ? "s" : ""} ${formattedMods}`,
    REPORT_REASON_MAX_LENGTH
  );

  logger.mention.info(`${object.id} by u/${resolvedAuthor} mentions ${formattedMods}`);

  // Atomically increment user's all-time mention count in Redis
  const mentionCount = await incrementUserMentionCount(resolvedAuthor, context);
  const repeatCountNote =
    mentionCount > 1 ? ` (${mentionCount.toLocaleString()} moderator mentions)` : "";
  if (mentionCount > 1) {
    logger.mention.info(
      `u/${resolvedAuthor} has mentioned r/${object.subredditName} ` +
      `moderators ${mentionCount.toLocaleString()} times`
    );
  }

  // Report Content
  if (settings.reportContent) {
    await context.reddit
      .report(object, { reason: actionReason })
      .then(() => logger.action.info(`Reported ${object.id}`))
      .catch((e) => logger.action.error(`Error reporting ${object.id}`, e));
  }

  // Lock Content
  if (settings.lockContent) {
    await object
      .lock()
      .then(() => logger.action.info(`Locked ${object.id}`))
      .catch((e) => logger.action.error(`Error locking ${object.id}`, e));
  }

  // Remove or Filter Content (with single retry on transient errors)
  if (settings.removeContent) {
    await removeWithRetry(object);
  } else if (settings.filterContent) {
    await filterWithRetry(object, actionReason);
  }

  // Send Modmail
  if (settings.modmailContent) {
    const modmailFooter =
      `\n\n*Notification generated by [Moderator Mentions](https://developers.reddit.com/apps/mod-mentions). ` +
      `Configure settings [here](https://developers.reddit.com/r/${object.subredditName}/apps/mod-mentions).*`;
    const body =
      `The moderator${is_plural ? "s" : ""} ${formattedMods} ` +
      `${is_plural ? "have" : "has"} been mentioned in a ${type}:\n\n` +
      `* **Link:** ${permalink}` +
      `\n* **User:** u/${resolvedAuthor}${repeatCountNote}` +
      ('title' in object ? `\n* **Title:** ${object.title}` : "") +
      (object.body ? `\n* **${bodyLabel}:**\n${quoteText(truncateText(object.body, MODMAIL_BODY_MAX_LENGTH))}` : "") +
      modmailFooter;
    const subjectPrefix = settings.modmailNotification ? "[Notification] " : "";

    await context.reddit.modMail.createModInboxConversation({
      subredditId: object.subredditId,
      subject: `${subjectPrefix}Moderator${is_plural ? "s" : ""} Mentioned`,
      bodyMarkdown: body,
    })
    .then(() => logger.notify.info(`Sent modmail about ${object.id}`))
    .catch((e) => logger.notify.error(`Error sending modmail about ${object.id}`, e));
  }

  const webhookURLs = parseWebhookURLs(settings.webhookURL);

  // Send to Slack
  const slackURLs = webhookURLs.filter((u) => u.startsWith("https://hooks.slack.com/"));
  if (slackURLs.length > 0) {
    const slackRawText =
      `*Link:* ${permalink}\n` +
      `*User:* <https://www.reddit.com/user/${resolvedAuthor}|u/${resolvedAuthor}>${repeatCountNote}` +
      ('title' in object ? `\n*Title:* ${formatSlackText(object.title)}` : "") +
      (object.body ? `\n*${bodyLabel}:* ${formatSlackText(object.body)}` : "");
    const slackHeader = truncateText(
      `The moderator${is_plural ? "s" : ""} ${formatMods(mentionedMods, "slack")} ` +
        `${is_plural ? "have" : "has"} been mentioned in a ${type}`,
      SLACK_TEXT_MAX_LENGTH
    );
    const slackPayload = {
      text: truncateText(
        `The moderator${is_plural ? "s" : ""} ${formattedMods} ` +
          `${is_plural ? "have" : "has"} been mentioned in a ${type}`,
        SLACK_TEXT_MAX_LENGTH
      ),
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: slackHeader,
          }
        }
      ],
      attachments: [
        {
          color: "#FF4500", // OrangeRed
          blocks: [
            {
              type: "context",
              elements: [
                {
                  type: "mrkdwn",
                  text: truncateText(slackRawText, SLACK_TEXT_MAX_LENGTH),
                }
              ]
            }
          ]
        }
      ]
    };
    const slackBody = JSON.stringify(slackPayload);
    for (const slackURL of slackURLs) {
      await fetch(slackURL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: slackBody,
      })
        .then((res) => {
          if (!res.ok) {
            throw new Error(`HTTP ${res.status} ${res.statusText}`);
          }
          logger.notify.info(`Sent Slack message about ${object.id}`);
        })
        .catch((e) => logger.notify.error(`Error sending Slack message about ${object.id}`, e));
    }
  }

  // Send to Discord
  const discordURLs = webhookURLs.filter((u) => u.startsWith("https://discord.com/api/webhooks/"));
  if (discordURLs.length > 0) {
    const embed: {
      color: number;
      fields: Array<{ name: string; value: string }>;
    } = {
      color: 16729344, // #FF4500 (OrangeRed)
      fields: [
        {
          name: "Link",
          value: permalink,
        },
        {
          name: "User",
          value: `[u/${resolvedAuthor}](https://www.reddit.com/user/${resolvedAuthor})${repeatCountNote}`,
        },
      ],
    };

    if ('title' in object) {
      embed.fields.push({
        name: "Title",
        value: truncateText(object.title, DISCORD_FIELD_MAX_LENGTH),
      });
    }

    if (object.body) {
      embed.fields.push({
        name: bodyLabel,
        value: truncateText(object.body, DISCORD_FIELD_MAX_LENGTH),
      });
    }

    const discordPayload = {
      username: "Moderator Mentions",
      avatar_url: "https://raw.githubusercontent.com/shiruken/mod-mentions/main/assets/icon.png",
      content: truncateText(
        `The moderator${is_plural ? "s" : ""} ${formatMods(mentionedMods, "discord")} ` +
          `${is_plural ? "have" : "has"} been mentioned in a ${type}`,
        DISCORD_CONTENT_MAX_LENGTH
      ),
      allowed_mentions: { parse: [] },
      embeds: [embed],
    };

    const discordBody = JSON.stringify(discordPayload);
    for (const discordURL of discordURLs) {
      await fetch(discordURL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: discordBody,
      })
        .then((res) => {
          if (!res.ok) {
            throw new Error(`HTTP ${res.status} ${res.statusText}`);
          }
          logger.notify.info(`Sent Discord message about ${object.id}`);
        })
        .catch((e) => logger.notify.error(`Error sending Discord message about ${object.id}`, e));
    }
  }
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
 * Remove a post or comment, retrying once after a short delay on transient failure
 * @param object The Post or Comment to remove
 */
async function removeWithRetry(object: Post | Comment): Promise<void> {
  for (let attempt = 1; attempt <= ACTION_ATTEMPTS; attempt++) {
    try {
      await object.remove();
      logger.action.info(`Removed ${object.id}`);
      return;
    } catch (e) {
      logger.action.error(
        `Error removing ${object.id} (attempt ${attempt}/${ACTION_ATTEMPTS})`,
        e
      );
      if (attempt < ACTION_ATTEMPTS) {
        await sleep(ACTION_RETRY_DELAY_MS);
      }
    }
  }
}

/**
 * Filter a post or comment to the ModQueue, retrying once after a short delay on transient failure
 * @param object The Post or Comment to filter
 * @param reason Moderator-facing reason for filtering
 */
async function filterWithRetry(object: Post | Comment, reason: string): Promise<void> {
  for (let attempt = 1; attempt <= ACTION_ATTEMPTS; attempt++) {
    try {
      await object.filter({ reason });
      logger.action.info(`Filtered ${object.id}`);
      return;
    } catch (e) {
      logger.action.error(
        `Error filtering ${object.id} (attempt ${attempt}/${ACTION_ATTEMPTS})`,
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

/**
 * Escape Slack mrkdwn control characters and convert Reddit Markdown links to Slack `<url|label>` syntax
 * @param text Raw post title or body text
 * @returns Slack mrkdwn-safe string
 */
function formatSlackText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, "<$2|$1>");
}

/**
 * Format string as quoted text in Reddit Markdown indented under a list item
 * @param text A string to format as quoted text
 * @returns A string containing quoted text
 */
function quoteText(text: string): string {
  return text
    .trim()
    .split("\n")
    .map((line) => (line.length ? `  > ${line}` : "  >"))
    .join("\n");
}

/**
 * Truncate text to fit within maxLength, appending an explicit truncation notice when shortened
 * @param text The string to truncate
 * @param maxLength Maximum allowed string length
 * @returns Original string if within limit, or truncated string ending with " [Truncated]"
 */
function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  return text.slice(0, maxLength - TRUNCATION_SUFFIX.length).trimEnd() + TRUNCATION_SUFFIX;
}

/**
 * Format usernames for notification messages
 * 
 * Supports Reddit (Modmail), Slack, and Discord formats
 * @param moderators A string array of usernames
 * @param format String specifying the desired output format
 * @returns A string of formatted usernames for display
 */
function formatMods(moderators: string[], format: "reddit" | "slack" | "discord"): string {
  moderators = moderators.map((moderator) => {
    if (format === "slack") {
      return `<https://www.reddit.com/user/${moderator}|u/${moderator}>`;
    } else if (format === "discord") {
      return `[u/${moderator}](https://www.reddit.com/user/${moderator})`;
    } else {
      return `u/${moderator}`;
    }
  });

  if (moderators.length === 1) {
    return moderators[0];
  } else if (moderators.length === 2) {
    return moderators.join(" and ");
  } else {
    const last = moderators.pop();
    return moderators.join(", ") + ", and " + last;
  }
}
